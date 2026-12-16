<?php
declare(strict_types=1);
namespace SnbdPortalBridge;

use WHMCS\Database\Capsule;

final class RegistrarDns
{
    private const ALLOWED_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA'];

    public function get(int $domainId): array
    {
        [$registrarName, $params] = $this->buildParams($domainId, 'GetDNS');
        $fnGet = $registrarName . '_GetDNS';
        $records = Guard::run(static fn () => $fnGet($params), 'registrar GetDNS');
        if (!is_array($records)) {
            throw BridgeError::module('Unexpected response from registrar GetDNS.');
        }
        if (isset($records['error'])) {
            throw BridgeError::module(Sanitize::message((string) $records['error'], 'Could not retrieve DNS records.'));
        }
        return array_values(array_filter(array_map([self::class, 'normaliseRecord'], $records)));
    }

    public function save(int $domainId, array $records): void
    {
        $sanitised = [];
        foreach ($records as $i => $rec) {
            if (!is_array($rec)) throw BridgeError::badRequest("records[$i] must be an object.");
            $type = strtoupper(trim((string) ($rec['type'] ?? '')));
            if (!in_array($type, self::ALLOWED_TYPES, true)) throw BridgeError::badRequest("records[$i].type invalid.");
            $address = trim((string) ($rec['address'] ?? ''));
            if ($address === '') throw BridgeError::badRequest("records[$i].address is required.");
            $hostname = trim((string) ($rec['hostname'] ?? ''));
            $ttl = max(0, (int) ($rec['ttl'] ?? 3600));
            $entry = ['hostname' => $hostname, 'type' => $type, 'address' => $address, 'ttl' => $ttl];
            if ($type === 'MX') $entry['priority'] = max(0, (int) ($rec['priority'] ?? 10));
            $sanitised[] = $entry;
        }
        [$registrarName, $params] = $this->buildParams($domainId, 'SaveDNS');

        // Spaceship's API uses type-specific field names (TXT.value and
        // MX.exchange/preference), while WHMCS registrar hooks expose the
        // conventional address/priority fields used by the portal. Calling
        // the stock hook with those generic names makes Spaceship reject any
        // TXT or MX record with a generic "Request validation error".
        if ($registrarName === 'spaceship') {
            $this->saveSpaceship($params, $sanitised);
            return;
        }

        $params['dnsrecords'] = $sanitised;
        $fnSave = $registrarName . '_SaveDNS';
        $result = Guard::run(static fn () => $fnSave($params), 'registrar SaveDNS');
        if (!is_array($result)) throw BridgeError::module('Unexpected response from registrar SaveDNS.');
        if (isset($result['error'])) throw BridgeError::module(Sanitize::message((string) $result['error'], 'Could not save DNS records.'));
    }

    /**
     * Save a complete zone through the Spaceship API. Its PUT endpoint is
     * replace-all, so the caller must pass the current records plus additions.
     */
    private function saveSpaceship(array $params, array $records): void
    {
        $items = [];
        foreach ($records as $i => $record) {
            $type = $record['type'];
            $item = [
                'type' => $type,
                'name' => $record['hostname'],
                'ttl' => $record['ttl'],
            ];
            if (in_array($type, ['A', 'AAAA'], true)) {
                $item['address'] = $record['address'];
            } elseif ($type === 'CNAME') {
                $item['cname'] = $record['address'];
            } elseif ($type === 'MX') {
                $item['exchange'] = $record['address'];
                $item['preference'] = $record['priority'];
            } elseif ($type === 'TXT') {
                $item['value'] = $record['address'];
            } elseif ($type === 'NS') {
                $item['nameserver'] = $record['address'];
            } else {
                throw BridgeError::badRequest("records[$i].type is not supported by the Spaceship DNS adapter.");
            }
            $items[] = $item;
        }

        $domain = (string) ($params['domainname'] ?? $params['domain'] ?? '');
        $apiKey = (string) ($params['API_Key'] ?? '');
        $apiSecret = (string) ($params['API_Secret'] ?? '');
        if ($domain === '' || $apiKey === '' || $apiSecret === '') {
            throw BridgeError::module('Spaceship DNS credentials are not configured.');
        }

        $ch = curl_init('https://spaceship.dev/api/v1/dns/records/' . rawurlencode($domain));
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HEADER => true,
            CURLOPT_TIMEOUT => 30,
            CURLOPT_CONNECTTIMEOUT => 10,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_CUSTOMREQUEST => 'PUT',
            CURLOPT_HTTPHEADER => [
                'X-Api-Key: ' . $apiKey,
                'X-Api-Secret: ' . $apiSecret,
                'Accept: application/json',
                'Content-Type: application/json',
            ],
            CURLOPT_POSTFIELDS => json_encode(['force' => true, 'items' => $items], JSON_THROW_ON_ERROR),
        ]);
        $response = curl_exec($ch);
        $curlError = curl_error($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $headerSize = (int) curl_getinfo($ch, CURLINFO_HEADER_SIZE);
        curl_close($ch);

        if ($curlError !== '') throw BridgeError::module('Spaceship DNS request failed.');
        $body = substr((string) $response, $headerSize);
        if ($status < 200 || $status >= 300) {
            $decoded = json_decode($body, true);
            $detail = is_array($decoded) ? ($decoded['detail'] ?? ($decoded['title'] ?? null)) : null;
            throw BridgeError::module(Sanitize::message((string) $detail, 'Could not save DNS records.'));
        }
    }

    /**
     * Build registrar params by:
     * 1. Load registrar name + decrypted credentials via WHMCS\Module\Registrar::buildParams()
     * 2. Inject sld / tld / domainname from tbldomains (bypasses encrypted call() validation)
     * 3. Include registrar PHP and verify function exists
     */
    private function buildParams(int $domainId, string $fn): array
    {
        $row = Capsule::table('tbldomains')->where('id', $domainId)->first(['registrar', 'domain']);
        if (!$row) throw BridgeError::module('Domain not found.');
        $registrarName = (string) $row->registrar;
        $domainFull    = (string) $row->domain;
        if ($registrarName === '') throw BridgeError::module('No registrar is set for this domain.');

        $dotPos = strpos($domainFull, '.');
        if ($dotPos === false) throw BridgeError::module('Invalid domain name in database.');
        $sld = substr($domainFull, 0, $dotPos);
        $tld = substr($domainFull, $dotPos + 1);

        // Load decrypted credentials via WHMCS registrar loader
        $reg = Guard::run(static fn () => new \WHMCS\Module\Registrar(), 'registrar init');
        if (!$reg instanceof \WHMCS\Module\Registrar) throw BridgeError::module('Could not initialise registrar module.');
        $loaded = Guard::run(static fn () => $reg->load($registrarName), 'registrar load');
        if (!$loaded) throw BridgeError::module('Could not load registrar module "' . $registrarName . '".');

        $params = Guard::run(static fn () => $reg->buildParams(), 'registrar buildParams');
        if (!is_array($params)) $params = [];

        // Inject domain fields that WHMCS normally sets from the domain record
        $params['sld']        = $sld;
        $params['tld']        = $tld;
        $params['domainname'] = $domainFull;
        $params['domain']     = $domainFull;

        // Include the registrar PHP file and verify the DNS function exists
        $registrarFile = ROOTDIR . '/modules/registrars/' . $registrarName . '/' . $registrarName . '.php';
        if (!file_exists($registrarFile)) {
            throw new BridgeError('not_allowed', 'Registrar module not found on disk.');
        }
        require_once $registrarFile;

        $fnName = $registrarName . '_' . $fn;
        if (!function_exists($fnName)) {
            throw new BridgeError('not_allowed', 'DNS management is not supported by the "' . $registrarName . '" registrar.');
        }

        return [$registrarName, $params];
    }

    private static function normaliseRecord(mixed $rec): ?array
    {
        if (!is_array($rec)) return null;
        $type = strtoupper(trim((string) ($rec['type'] ?? '')));
        if ($type === '' || !in_array($type, self::ALLOWED_TYPES, true)) return null;
        // Spaceship returns its API names (name, exchange/preference, value,
        // cname, nameserver), while other WHMCS registrar hooks return the
        // portal's generic hostname/address/priority names. Accept both so a
        // successful save survives the bridge's confirmation read-back.
        $hostname = $rec['hostname'] ?? $rec['name'] ?? '';
        $address = $rec['address'] ?? match ($type) {
            'MX' => $rec['exchange'] ?? '',
            'TXT' => $rec['value'] ?? '',
            'CNAME' => $rec['cname'] ?? '',
            'NS' => $rec['nameserver'] ?? '',
            default => '',
        };
        $entry = [
            'hostname' => (string) $hostname,
            'type'     => $type,
            'address'  => (string) $address,
            'ttl'      => max(0, (int) ($rec['ttl'] ?? 3600)),
        ];
        if ($type === 'MX') $entry['priority'] = max(0, (int) ($rec['priority'] ?? $rec['preference'] ?? 10));
        return $entry;
    }
}
