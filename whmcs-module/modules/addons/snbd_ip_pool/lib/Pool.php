<?php

declare(strict_types=1);

namespace SnbdIpPool;

use WHMCS\Database\Capsule;

/**
 * WHMCS database side of the pool: manual IP rows, live service holders, node lookups and the
 * Proxmox inventory cache.
 */
final class Pool
{
    public const TABLE = 'mod_snbd_ip_pool';
    public const MODULE = 'snbd_ip_pool';
    public const NODE_TYPES = ['puqProxmoxKVM', 'pvewhmcs'];
    /** Service statuses that still hold their IP. Everything else releases it. */
    public const HOLDING = ['Pending', 'Active', 'Suspended'];

    public static function ensureSchema(): void
    {
        $schema = Capsule::schema();
        if (!$schema->hasTable(self::TABLE)) {
            $schema->create(self::TABLE, static function ($table): void {
                $table->increments('id');
                $table->unsignedInteger('server_id');
                $table->string('ip', 45);
                $table->string('ipv6', 45)->default('');
                $table->string('note', 255)->default('');
                $table->string('added_by', 64)->default('');
                $table->dateTime('created_at');
                $table->unique(['server_id', 'ip']);
            });
        }
        if (!$schema->hasTable(Inventory::TABLE)) {
            $schema->create(Inventory::TABLE, static function ($table): void {
                $table->unsignedInteger('server_id')->primary();
                $table->dateTime('synced_at')->nullable();
                $table->boolean('ok')->default(false);
                $table->string('error', 255)->default('');
                $table->dateTime('good_at')->nullable();
                $table->longText('data')->nullable();
            });
        }
    }

    /** @return list<object{id: int, name: string}> */
    public static function nodes(): array
    {
        $out = [];
        foreach (self::nodeRows() as $row) {
            $out[] = (object) ['id' => (int) $row->id, 'name' => (string) $row->name];
        }
        return $out;
    }

    /**
     * BDIX node servers with the credentials the Proxmox client needs.
     *
     * @return list<object{id: int, name: string, ipaddress: string, username: string, password: string}>
     */
    public static function nodeRows(): array
    {
        $out = [];
        $rows = Capsule::table('tblservers')->whereIn('type', self::NODE_TYPES)->orderBy('name')
            ->get(['id', 'name', 'ipaddress', 'username', 'password']);
        foreach ($rows as $row) {
            $out[] = (object) [
                'id' => (int) $row->id,
                'name' => (string) $row->name,
                'ipaddress' => (string) $row->ipaddress,
                'username' => (string) $row->username,
                'password' => (string) $row->password,
            ];
        }
        return $out;
    }

    public static function node(int $serverId): ?object
    {
        foreach (self::nodes() as $node) {
            if ($node->id === $serverId) {
                return $node;
            }
        }
        return null;
    }

    /** @return list<array{id: int, ip: string, ipv6: string, note: string}> */
    public static function manual(int $serverId): array
    {
        $out = [];
        $rows = Capsule::table(self::TABLE)->where('server_id', $serverId)->orderBy('id')->get();
        foreach ($rows as $row) {
            $out[] = ['id' => (int) $row->id, 'ip' => (string) $row->ip, 'ipv6' => (string) $row->ipv6, 'note' => (string) $row->note];
        }
        return $out;
    }

    public static function insert(int $serverId, string $ip, string $ipv6, string $note, string $addedBy): bool
    {
        if (Capsule::table(self::TABLE)->where('server_id', $serverId)->where('ip', $ip)->exists()) {
            return false;
        }
        Capsule::table(self::TABLE)->insert([
            'server_id' => $serverId,
            'ip' => $ip,
            'ipv6' => $ipv6,
            'note' => mb_substr($note, 0, 255),
            'added_by' => mb_substr($addedBy, 0, 64),
            'created_at' => date('Y-m-d H:i:s'),
        ]);
        return true;
    }

    public static function delete(int $serverId, int $id): bool
    {
        return Capsule::table(self::TABLE)->where('server_id', $serverId)->where('id', $id)->delete() > 0;
    }

    /**
     * Address (IPv4 or IPv6) => service holding it, across every server. Active beats Suspended beats Pending.
     *
     * @return array<string, array{service_id: int, client_id: int, domain: string, status: string}>
     */
    public static function holdingMap(): array
    {
        $rank = ['Active' => 0, 'Suspended' => 1, 'Pending' => 2];
        $map = [];
        $rows = Capsule::table('tblhosting')
            ->whereIn('domainstatus', self::HOLDING)
            ->where(static function ($q): void {
                $q->where('dedicatedip', '<>', '')->orWhere('assignedips', '<>', '');
            })
            ->orderBy('id')
            ->get(['id', 'userid', 'domain', 'domainstatus', 'dedicatedip', 'assignedips']);

        foreach ($rows as $row) {
            $holder = [
                'service_id' => (int) $row->id,
                'client_id' => (int) $row->userid,
                'domain' => (string) $row->domain,
                'status' => (string) $row->domainstatus,
            ];
            foreach (IpParser::addresses((string) $row->dedicatedip . ' ' . (string) $row->assignedips) as $address) {
                $current = $map[$address] ?? null;
                if ($current === null || ($rank[$holder['status']] ?? 9) < ($rank[$current['status']] ?? 9)) {
                    $map[$address] = $holder;
                }
            }
        }
        return $map;
    }

    /**
     * IPv4s that services on this node used to hold and no longer do (terminated, cancelled, etc.).
     *
     * @return list<array{ip: string, last: array{service_id: int, client_id: int, domain: string, status: string}}>
     */
    public static function releasedFromNode(int $serverId): array
    {
        $out = [];
        $rows = Capsule::table('tblhosting')
            ->where('server', $serverId)
            ->whereNotIn('domainstatus', self::HOLDING)
            ->where(static function ($q): void {
                $q->where('dedicatedip', '<>', '')->orWhere('assignedips', '<>', '');
            })
            ->orderByDesc('id')
            ->get(['id', 'userid', 'domain', 'domainstatus', 'dedicatedip', 'assignedips']);

        foreach ($rows as $row) {
            $last = [
                'service_id' => (int) $row->id,
                'client_id' => (int) $row->userid,
                'domain' => (string) $row->domain,
                'status' => (string) $row->domainstatus,
            ];
            foreach (IpParser::addresses((string) $row->dedicatedip . ' ' . (string) $row->assignedips) as $address) {
                if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
                    $out[] = ['ip' => $address, 'last' => $last];
                }
            }
        }
        return $out;
    }

    /** @return array{synced_at: ?string, ok: bool, error: string, good_at: ?string, good: ?array} | null */
    public static function loadInventory(int $serverId): ?array
    {
        $row = Capsule::table(Inventory::TABLE)->where('server_id', $serverId)->first();
        if ($row === null) {
            return null;
        }
        $good = $row->data !== null ? json_decode((string) $row->data, true) : null;
        return [
            'synced_at' => $row->synced_at !== null ? (string) $row->synced_at : null,
            'ok' => (bool) $row->ok,
            'error' => (string) $row->error,
            'good_at' => $row->good_at !== null ? (string) $row->good_at : null,
            'good' => is_array($good) ? $good : null,
        ];
    }

    /** @param array{synced_at: string, ok: bool, error: string, good_at: ?string, good: ?array} $state */
    public static function saveInventory(int $serverId, array $state): void
    {
        Capsule::table(Inventory::TABLE)->updateOrInsert(
            ['server_id' => $serverId],
            [
                'synced_at' => $state['synced_at'],
                'ok' => $state['ok'],
                'error' => mb_substr($state['error'], 0, 255),
                'good_at' => $state['good_at'],
                'data' => $state['good'] === null ? null : json_encode($state['good'], JSON_UNESCAPED_SLASHES),
            ]
        );
    }

    /**
     * IPv4 => VM using it, across every BDIX node, from the last good sync of each node.
     *
     * @return array<string, array{server_id: int, node: string, vmid: int, name: string, source: string}>
     */
    public static function inUseMap(): array
    {
        $map = [];
        foreach (self::nodeRows() as $node) {
            $state = self::loadInventory($node->id);
            foreach (($state['good']['vms'] ?? []) as $vm) {
                foreach ($vm['ips'] ?? [] as $addr) {
                    $map[$addr['ip']] ??= [
                        'server_id' => $node->id,
                        'node' => $node->name,
                        'vmid' => (int) $vm['vmid'],
                        'name' => (string) $vm['name'],
                        'source' => (string) $addr['source'],
                    ];
                }
            }
        }
        return $map;
    }

    /**
     * Status rows for one node, from manual IPs, released IPs and the Proxmox in-use map.
     *
     * @return list<array<string, mixed>>
     */
    public static function rows(int $serverId): array
    {
        return PoolStatus::build(
            self::manual($serverId),
            self::holdingMap(),
            self::releasedFromNode($serverId),
            self::inUseMap()
        );
    }

    public static function consoleSecret(): string
    {
        return Settings::getSecret('console_secret');
    }
}
