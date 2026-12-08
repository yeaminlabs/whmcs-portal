<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * Read-only Proxmox VE API calls (GET only) with bounded parallelism.
 *
 * Proxmox nodes here use self-signed certificates, so peer verification is off, the same as
 * the puqProxmoxKVM module does. Only GET requests are made.
 */
final class ProxmoxClient
{
    public const PORT = 8006;

    /**
     * @param list<array{key: string, url: string, token: string}> $requests
     * @return array<string, array{code: int, body: string}>
     */
    public static function getMany(array $requests, int $concurrency = 16, int $timeout = 5): array
    {
        $results = [];
        $queue = $requests;
        $active = [];
        $mh = curl_multi_init();

        $start = static function () use (&$queue, &$active, $mh, $timeout): void {
            $req = array_shift($queue);
            if ($req === null) {
                return;
            }
            $ch = curl_init($req['url']);
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_SSL_VERIFYPEER => false,
                CURLOPT_SSL_VERIFYHOST => 0,
                CURLOPT_TIMEOUT => $timeout,
                CURLOPT_CONNECTTIMEOUT => 4,
                CURLOPT_HTTPHEADER => ['Authorization: PVEAPIToken=' . $req['token']],
            ]);
            curl_multi_add_handle($mh, $ch);
            $active[spl_object_id($ch)] = ['ch' => $ch, 'key' => $req['key']];
        };

        for ($i = 0; $i < $concurrency && $queue !== []; $i++) {
            $start();
        }

        while ($active !== []) {
            curl_multi_exec($mh, $running);
            curl_multi_select($mh, 0.5);
            while (($info = curl_multi_info_read($mh)) !== false) {
                $ch = $info['handle'];
                $id = spl_object_id($ch);
                $key = $active[$id]['key'];
                $results[$key] = [
                    'code' => (int) curl_getinfo($ch, CURLINFO_HTTP_CODE),
                    'body' => $info['result'] === CURLE_OK ? (string) curl_multi_getcontent($ch) : '',
                ];
                curl_multi_remove_handle($mh, $ch);
                curl_close($ch);
                unset($active[$id]);
                $start();
            }
        }
        curl_multi_close($mh);

        return $results;
    }

    public static function baseUrl(string $host): string
    {
        return 'https://' . $host . ':' . self::PORT . '/api2/json';
    }
}
