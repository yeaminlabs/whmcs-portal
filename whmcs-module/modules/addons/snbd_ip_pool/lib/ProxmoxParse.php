<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * Pure parsing of Proxmox API answers into the IPv4 addresses a VM is using.
 *
 * Three sources, in order of trust:
 *  - cloud-init: ipconfigN in the VM config (what was asked for at creation)
 *  - guest agent: network-get-interfaces on a running VM (what the VM really has)
 *  - VM name: names like "63.151-vps-..." or "62-120-vps-..." (weak; treated as in use, so a
 *    free IP is never handed out while a VM name claims it)
 */
final class ProxmoxParse
{
    public const VENDOR_BASE = '103.112.';
    /** Third octets the vendor ranges use (103.112.62.x and 103.112.63.x). */
    public const VENDOR_THIRD = ['62', '63'];

    public const SRC_CLOUD_INIT = 'cloud-init';
    public const SRC_AGENT = 'guest agent';
    public const SRC_NAME = 'VM name';

    /** @return list<string> */
    public static function cloudInitIps(array $config): array
    {
        $out = [];
        foreach ($config as $key => $value) {
            if (!is_string($key) || preg_match('/^ipconfig\d+$/', $key) !== 1) {
                continue;
            }
            if (preg_match_all('/ip=(\d{1,3}(?:\.\d{1,3}){3})/', (string) $value, $m) > 0) {
                $out = array_merge($out, $m[1]);
            }
        }
        return self::unique($out);
    }

    /** @return list<string> */
    public static function agentIps(array $response): array
    {
        $out = [];
        $interfaces = $response['data']['result'] ?? [];
        if (!is_array($interfaces)) {
            return [];
        }
        foreach ($interfaces as $if) {
            foreach (($if['ip-addresses'] ?? []) as $addr) {
                if (($addr['ip-address-type'] ?? '') !== 'ipv4') {
                    continue;
                }
                $ip = (string) ($addr['ip-address'] ?? '');
                if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false && !str_starts_with($ip, '127.')) {
                    $out[] = $ip;
                }
            }
        }
        return self::unique($out);
    }

    /** @return list<string> */
    public static function nameIps(string $name): array
    {
        if (preg_match('/^(\d{1,3})[.-](\d{1,3})(?:[-.]|$)/', $name, $m) !== 1) {
            return [];
        }
        if (!in_array($m[1], self::VENDOR_THIRD, true) || (int) $m[2] > 255) {
            return [];
        }
        return [self::VENDOR_BASE . $m[1] . '.' . (int) $m[2]];
    }

    /**
     * IPs for one VM with the sources they came from.
     *
     * @return list<array{ip: string, source: string}>
     */
    public static function vmAddresses(array $config, array $agentResponse, string $name): array
    {
        $out = [];
        foreach (self::cloudInitIps($config) as $ip) {
            $out[$ip][] = self::SRC_CLOUD_INIT;
        }
        foreach (self::agentIps($agentResponse) as $ip) {
            $out[$ip][] = self::SRC_AGENT;
        }
        foreach (self::nameIps($name) as $ip) {
            $out[$ip][] = self::SRC_NAME;
        }
        $rows = [];
        foreach ($out as $ip => $sources) {
            $rows[] = ['ip' => (string) $ip, 'source' => implode(' + ', $sources)];
        }
        return $rows;
    }

    /** @return list<string> */
    private static function unique(array $values): array
    {
        return array_values(array_unique($values));
    }
}
