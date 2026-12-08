<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * Builds the status list for one BDIX node from pure data (no database), so it can be tested alone.
 *
 * Status is derived, never stored. An address is "assigned" when:
 *  - a service holds it in a holding status (Pending, Active, Suspended), on any server, or
 *  - a Proxmox VM on any BDIX node uses it (cloud-init, guest agent or VM name).
 * Otherwise it is "free". Terminated or cancelled services release their IPs automatically.
 */
final class PoolStatus
{
    /**
     * @param list<array{id: int, ip: string, ipv6: string, note: string}> $manual   IPs added by hand for this node
     * @param array<string, array{service_id: int, client_id: int, domain: string, status: string}> $holding
     *        address (IPv4 or IPv6) => service holding it, across all servers
     * @param list<array{ip: string, last: array{service_id: int, client_id: int, domain: string, status: string}}> $released
     *        IPv4s that belonged to services on this node which are no longer holding them
     * @param array<string, array{server_id: int, node: string, vmid: int, name: string, source: string}> $inUse
     *        IPv4 => VM using it, across all BDIX nodes
     * @return list<array<string, mixed>>
     */
    public static function build(array $manual, array $holding, array $released, array $inUse = []): array
    {
        $rows = [];
        $index = [];

        foreach ($manual as $m) {
            if (isset($index[$m['ip']])) {
                continue;
            }
            $index[$m['ip']] = count($rows);
            $rows[] = [
                'ip' => $m['ip'],
                'ipv6' => $m['ipv6'],
                'pool_id' => (int) $m['id'],
                'note' => $m['note'],
                'source' => 'pool',
                'last' => null,
            ];
        }

        foreach ($released as $r) {
            if (isset($index[$r['ip']])) {
                $i = $index[$r['ip']];
                if ($rows[$i]['last'] === null) {
                    $rows[$i]['last'] = $r['last'];
                    $rows[$i]['source'] = 'pool+released';
                }
                continue;
            }
            $index[$r['ip']] = count($rows);
            $rows[] = [
                'ip' => $r['ip'],
                'ipv6' => '',
                'pool_id' => null,
                'note' => '',
                'source' => 'released',
                'last' => $r['last'],
            ];
        }

        foreach ($rows as $i => $row) {
            $holder = $holding[$row['ip']] ?? null;
            if ($holder === null && $row['ipv6'] !== '') {
                $holder = $holding[$row['ipv6']] ?? null;
            }
            $vm = $inUse[$row['ip']] ?? null;

            if ($holder !== null) {
                $reason = 'service';
            } elseif ($vm !== null) {
                $reason = 'proxmox';
            } else {
                $reason = 'none';
            }

            $rows[$i]['status'] = $reason === 'none' ? 'free' : 'assigned';
            $rows[$i]['reason'] = $reason;
            $rows[$i]['holder'] = $holder;
            $rows[$i]['vm'] = $vm;
            // Removing a manual row only edits this list. It never touches the service or the VM,
            // so any manually added row can be removed (e.g. to move it to the node its VM is on).
            $rows[$i]['removable'] = $row['pool_id'] !== null;
        }

        usort($rows, static fn (array $a, array $b): int =>
            ($a['status'] === 'free' ? 0 : 1) <=> ($b['status'] === 'free' ? 0 : 1));

        return $rows;
    }

    /**
     * @param list<array<string, mixed>> $rows
     * @return array{free: int, assigned: int, total: int}
     */
    public static function counts(array $rows): array
    {
        $free = 0;
        foreach ($rows as $row) {
            if ($row['status'] === 'free') {
                $free++;
            }
        }
        return ['free' => $free, 'assigned' => count($rows) - $free, 'total' => count($rows)];
    }
}
