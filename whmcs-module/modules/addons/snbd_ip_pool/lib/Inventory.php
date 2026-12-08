<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * Proxmox VM inventory per BDIX node, cached in mod_snbd_ip_pool_inventory.
 *
 * The cache keeps the last good sync (vms, good_at). A failed sync records the error and keeps the
 * previous good data, so a node that is down does not make its IPs look free.
 */
final class Inventory
{
    public const TABLE = 'mod_snbd_ip_pool_inventory';
    public const MAX_AGE = 600; // seconds before a page load or console read re-syncs

    /**
     * Fetch every VM on one BDIX node. Never throws; failures come back as ok = false.
     *
     * @param object{ipaddress: string, username: string, password: string, name: string} $server
     * @return array{ok: bool, error: string, pve_nodes: list<string>, vms: list<array<string, mixed>>, unreadable: int}
     */
    public static function fetch(object $server): array
    {
        $token = (string) $server->username . '=' . self::secret((string) $server->password);
        $base = ProxmoxClient::baseUrl((string) $server->ipaddress);
        $fail = static fn (string $error): array => [
            'ok' => false, 'error' => $error, 'pve_nodes' => [], 'vms' => [], 'unreadable' => 0,
        ];

        $first = ProxmoxClient::getMany([['key' => 'nodes', 'url' => $base . '/nodes', 'token' => $token]]);
        $nodes = $first['nodes'] ?? ['code' => 0, 'body' => ''];
        if ($nodes['code'] !== 200) {
            return $fail('Proxmox API did not answer (HTTP ' . $nodes['code'] . ').');
        }
        $pveNodes = [];
        foreach ((json_decode($nodes['body'], true)['data'] ?? []) as $n) {
            if (isset($n['node'])) {
                $pveNodes[] = (string) $n['node'];
            }
        }
        if ($pveNodes === []) {
            return $fail('Proxmox returned no nodes.');
        }

        $requests = [];
        foreach ($pveNodes as $pn) {
            $requests[] = ['key' => 'qemu:' . $pn, 'url' => $base . '/nodes/' . rawurlencode($pn) . '/qemu', 'token' => $token];
        }
        $lists = ProxmoxClient::getMany($requests);

        $vmRefs = [];
        $error = '';
        foreach ($pveNodes as $pn) {
            $res = $lists['qemu:' . $pn] ?? ['code' => 0, 'body' => ''];
            if ($res['code'] !== 200) {
                $error = 'Could not list VMs on ' . $pn . ' (HTTP ' . $res['code'] . ').';
                continue;
            }
            foreach ((json_decode($res['body'], true)['data'] ?? []) as $vm) {
                $vmRefs[] = [
                    'node' => $pn,
                    'vmid' => (int) ($vm['vmid'] ?? 0),
                    'name' => (string) ($vm['name'] ?? ''),
                    'status' => (string) ($vm['status'] ?? ''),
                ];
            }
        }
        if ($vmRefs === [] && $error !== '') {
            return $fail($error);
        }

        $detail = [];
        foreach ($vmRefs as $vm) {
            $prefix = $vm['node'] . ':' . $vm['vmid'];
            $detail[] = ['key' => 'cfg:' . $prefix, 'url' => $base . '/nodes/' . rawurlencode($vm['node']) . '/qemu/' . $vm['vmid'] . '/config', 'token' => $token];
            if ($vm['status'] === 'running') {
                $detail[] = ['key' => 'agent:' . $prefix, 'url' => $base . '/nodes/' . rawurlencode($vm['node']) . '/qemu/' . $vm['vmid'] . '/agent/network-get-interfaces', 'token' => $token];
            }
        }
        $answers = ProxmoxClient::getMany($detail);

        $vms = [];
        $unreadable = 0;
        foreach ($vmRefs as $vm) {
            $prefix = $vm['node'] . ':' . $vm['vmid'];
            $cfg = $answers['cfg:' . $prefix] ?? ['code' => 0, 'body' => ''];
            if ($cfg['code'] !== 200) {
                $unreadable++;
            }
            $config = $cfg['code'] === 200 ? (json_decode($cfg['body'], true)['data'] ?? []) : [];
            $agentBody = $answers['agent:' . $prefix] ?? ['code' => 0, 'body' => ''];
            $agent = $agentBody['code'] === 200 ? (json_decode($agentBody['body'], true) ?? []) : [];

            $vms[] = $vm + [
                'ips' => ProxmoxParse::vmAddresses(is_array($config) ? $config : [], is_array($agent) ? $agent : [], $vm['name']),
                'agent' => $agentBody['code'] === 200,
            ];
        }

        return [
            'ok' => true,
            'error' => $unreadable > 0 ? $unreadable . ' VM config(s) could not be read; their IPs may be missing.' : '',
            'pve_nodes' => $pveNodes,
            'vms' => $vms,
            'unreadable' => $unreadable,
        ];
    }

    /**
     * Re-sync any node whose cache is older than MAX_AGE (or was never synced).
     *
     * @param list<object> $servers
     */
    public static function refreshStale(array $servers, bool $force = false): void
    {
        foreach ($servers as $server) {
            $cached = Pool::loadInventory((int) $server->id);
            $age = $cached === null || $cached['synced_at'] === null
                ? PHP_INT_MAX
                : time() - strtotime((string) $cached['synced_at']);
            if (!$force && $age < self::MAX_AGE) {
                continue;
            }
            $result = self::fetch($server);
            $good = $result['ok'] ? $result : ($cached['good'] ?? null);
            Pool::saveInventory((int) $server->id, [
                'synced_at' => date('Y-m-d H:i:s'),
                'ok' => $result['ok'],
                'error' => (string) $result['error'],
                'good_at' => $result['ok'] ? date('Y-m-d H:i:s') : ($cached['good_at'] ?? null),
                'good' => $good,
            ]);
        }
    }

    private static function secret(string $stored): string
    {
        return function_exists('decrypt') ? (string) \call_user_func('decrypt', $stored) : $stored;
    }
}
