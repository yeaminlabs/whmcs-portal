<?php
/**
 * Tests for snbd_ip_pool pure logic (parser, status derivation, console signing).
 * Runs without WHMCS:  php tests/ip_pool/run.php
 */

declare(strict_types=1);

use SnbdIpPool\ConsoleApi;
use SnbdIpPool\IpParser;
use SnbdIpPool\PoolStatus;
use SnbdIpPool\ProxmoxParse;

error_reporting(E_ALL);
ini_set('display_errors', '1');

require __DIR__ . '/../../modules/addons/snbd_ip_pool/lib/autoload.php';

$failures = 0;
$passed = 0;

function check(bool $cond, string $what): void
{
    global $failures, $passed;
    if ($cond) {
        $passed++;
        return;
    }
    $failures++;
    echo "FAIL: {$what}\n";
}

function same(mixed $expected, mixed $actual, string $what): void
{
    check($expected === $actual, $what . ' — expected ' . var_export($expected, true) . ', got ' . var_export($actual, true));
}

// ---------------------------------------------------------------- IpParser

$vendor = <<<TXT
New IP:
1)  103.112.62.151
2001:df1:194::62:151

2)  103.112.63.151
2001:df1:194::63:151

3)  103.112.62.152
2001:df1:194::62:152

4)  103.112.63.152
2001:df1:194::63:152
TXT;

$p = IpParser::parse($vendor);
same(4, count($p['entries']), 'vendor layout: four IPv4 entries');
same('103.112.62.151', $p['entries'][0]['ipv4'], 'vendor layout: first IPv4');
same('2001:df1:194::62:151', $p['entries'][0]['ipv6'], 'vendor layout: IPv6 pairs with preceding IPv4');
same('2001:df1:194::63:152', $p['entries'][3]['ipv6'], 'vendor layout: last IPv6 pairs');
same([], $p['invalid'], 'vendor layout: nothing invalid (list numbers and words ignored)');

$plain = IpParser::parse("103.112.62.1\n103.112.62.2, 103.112.62.3;103.112.62.4");
same(4, count($plain['entries']), 'plain list split on newline, comma, semicolon');
same('', $plain['entries'][0]['ipv6'], 'plain IPv4 has empty IPv6');

$dup = IpParser::parse("103.112.62.9\n103.112.62.9\n2001:db8::9\n103.112.62.10");
same(2, count($dup['entries']), 'duplicate IPv4 is skipped');
same(1, $dup['duplicates'], 'duplicate counted');
same('', $dup['entries'][0]['ipv6'], 'IPv6 after a duplicate does not attach to the earlier entry');

$bad = IpParser::parse("103.112.62.256\n2001:db8::1\n103.112.62.5/32");
same(1, count($bad['entries']), 'only valid IPv4 becomes an entry');
same('103.112.62.5', $bad['entries'][0]['ipv4'], '/32 suffix is accepted');
check(count($bad['invalid']) === 2, 'invalid octet and orphan IPv6 are reported');

$v6case = IpParser::parse("103.112.62.7\n2001:DF1:0194:0000::0062:0007");
same('2001:df1:194::62:7', $v6case['entries'][0]['ipv6'], 'IPv6 is normalised to lowercase canonical form');

same(['103.112.62.8', '2001:df1:194::62:8'], IpParser::addresses('103.112.62.8,2001:df1:194::62:8'), 'addresses() reads IPv4 and IPv6 from a WHMCS field');
same([], IpParser::addresses(''), 'addresses() empty field');

// ---------------------------------------------------------------- PoolStatus

$last = ['service_id' => 1, 'client_id' => 5, 'domain' => 'old.example', 'status' => 'Terminated'];
$holder = ['service_id' => 2, 'client_id' => 6, 'domain' => 'live.example', 'status' => 'Active'];

$manual = [
    ['id' => 10, 'ip' => '103.112.62.151', 'ipv6' => '2001:df1:194::62:151', 'note' => 'batch A'],
    ['id' => 11, 'ip' => '103.112.63.151', 'ipv6' => '', 'note' => ''],
];
$released = [
    ['ip' => '103.112.62.151', 'last' => $last],   // manual and released: same IP, shown once
    ['ip' => '103.112.62.110', 'last' => $last],   // released only, auto-listed as free
    ['ip' => '103.112.62.110', 'last' => ['service_id' => 9, 'client_id' => 1, 'domain' => 'x', 'status' => 'Cancelled']],
];
$holding = [
    '103.112.63.151' => $holder,
];

$rows = PoolStatus::build($manual, $holding, $released);
same(3, count($rows), 'one row per IP: manual 62.151, manual 63.151, released 62.110');
$byIp = [];
foreach ($rows as $r) {
    $byIp[$r['ip']] = $r;
}
same('free', $byIp['103.112.62.151']['status'], 'manual IP with no holder is free');
same('pool+released', $byIp['103.112.62.151']['source'], 'manual IP that a service released is tagged pool+released');
same(true, $byIp['103.112.62.151']['removable'], 'free manual IP is removable');
same('assigned', $byIp['103.112.63.151']['status'], 'IP held by an Active service is assigned');
same(true, $byIp['103.112.63.151']['removable'], 'assigned manual IP is still removable (list edit only)');
same('live.example', $byIp['103.112.63.151']['holder']['domain'], 'assigned IP reports its holder');
same('free', $byIp['103.112.62.110']['status'], 'released IP is auto-listed as free');
same('released', $byIp['103.112.62.110']['source'], 'released IP source');
same(false, $byIp['103.112.62.110']['removable'], 'released-only IP is not removable (no manual row)');
same(0, $rows[0]['status'] === 'free' ? 0 : 1, 'free rows sort before assigned rows');

$ipv6Holder = PoolStatus::build(
    [['id' => 20, 'ip' => '103.112.64.1', 'ipv6' => '2001:db8::1', 'note' => '']],
    ['2001:db8::1' => $holder],
    []
);
same('assigned', $ipv6Holder[0]['status'], 'IPv6 holder marks the paired IPv4 as assigned');

$counts = PoolStatus::counts($rows);
same(['free' => 2, 'assigned' => 1, 'total' => 3], $counts, 'counts');

// ---------------------------------------------------------------- ConsoleApi

$secret = str_repeat('a', 64);
$body = '{"server_id":7}';
$now = 1_800_000_000;
$sig = ConsoleApi::sign($secret, $now, $body);

check(ConsoleApi::verify($secret, (string) $now, $body, $sig, $now), 'valid signature accepted');
check(ConsoleApi::verify($secret, (string) $now, $body, strtoupper($sig), $now), 'uppercase hex signature accepted');
check(!ConsoleApi::verify($secret, (string) ($now - 121), $body, $sig, $now), 'stale timestamp rejected');
check(!ConsoleApi::verify($secret, (string) ($now + 121), $body, $sig, $now), 'future timestamp rejected');
check(!ConsoleApi::verify($secret, (string) $now, '{"server_id":20}', $sig, $now), 'tampered body rejected');
check(!ConsoleApi::verify(str_repeat('b', 64), (string) $now, $body, $sig, $now), 'wrong secret rejected');
check(!ConsoleApi::verify($secret, '', $body, $sig, $now), 'missing timestamp rejected');
check(!ConsoleApi::verify($secret, (string) $now, $body, 'nothex', $now), 'malformed signature rejected');
check(!ConsoleApi::verify('short', (string) $now, $body, ConsoleApi::sign('short', $now, $body), $now), 'secret shorter than 32 chars rejected');
check(strlen(ConsoleApi::newSecret()) === 64, 'generated secret is 64 hex chars');

$free = ConsoleApi::freeList($rows);
same(['103.112.62.151', '103.112.62.110'], array_column($free, 'ip'), 'console receives only free IPs');

// ---------------------------------------------------------------- ProxmoxParse

same(['103.112.63.151'], ProxmoxParse::cloudInitIps(['ipconfig0' => 'ip=103.112.63.151/32,gw=103.112.63.1', 'net0' => 'virtio=AA:BB,bridge=vmbr0']), 'cloud-init IP from ipconfig0, net0 ignored');
same([], ProxmoxParse::cloudInitIps(['ipconfig0' => 'ip=dhcp']), 'dhcp ipconfig gives no IP');
same(['103.112.63.92'], ProxmoxParse::agentIps(['data' => ['result' => [
    ['name' => 'lo', 'ip-addresses' => [['ip-address' => '127.0.0.1', 'ip-address-type' => 'ipv4']]],
    ['name' => 'eth0', 'ip-addresses' => [
        ['ip-address' => '103.112.63.92', 'ip-address-type' => 'ipv4'],
        ['ip-address' => '2001:df1::1', 'ip-address-type' => 'ipv6'],
    ]],
]]]), 'guest agent: IPv4 only, loopback dropped');
same([], ProxmoxParse::agentIps([]), 'guest agent empty answer');
same(['103.112.62.151'], ProxmoxParse::nameIps('62.151-vps-2727-2003'), 'VM name 62.151 maps to 103.112.62.151');
same(['103.112.63.120'], ProxmoxParse::nameIps('63-120-vps-2617-1894'), 'VM name with dash separator');
same([], ProxmoxParse::nameIps('Ubuntu-22-04'), 'template name gives no IP');
same([], ProxmoxParse::nameIps('10.0.0.5-box'), 'non-vendor name gives no IP');
$vmAddr = ProxmoxParse::vmAddresses(['ipconfig0' => 'ip=103.112.63.151/32'], [], '63.151-vps-925-2007');
same([['ip' => '103.112.63.151', 'source' => 'cloud-init + VM name']], $vmAddr, 'cloud-init and name agree: one IP, both sources');

// ---------------------------------------------------------------- PoolStatus with Proxmox in-use

$node2Manual = [
    ['id' => 1, 'ip' => '103.112.62.151', 'ipv6' => '', 'note' => ''],
    ['id' => 2, 'ip' => '103.112.62.152', 'ipv6' => '', 'note' => ''],
    ['id' => 3, 'ip' => '103.112.63.151', 'ipv6' => '', 'note' => ''],
];
$inUse = [
    '103.112.62.151' => ['server_id' => 20, 'node' => 'BDIX-Node2', 'vmid' => 110, 'name' => '62.151-vps-2727-2003', 'source' => 'guest agent'],
    '103.112.63.151' => ['server_id' => 7, 'node' => 'BDIX-Node1', 'vmid' => 150, 'name' => '63.151-vps-925-2007', 'source' => 'cloud-init'],
];
$withProxmox = PoolStatus::build($node2Manual, [], [], $inUse);
$byIp2 = array_column($withProxmox, null, 'ip');
same('assigned', $byIp2['103.112.62.151']['status'], 'IP live on a VM is assigned even with no service');
same('proxmox', $byIp2['103.112.62.151']['reason'], 'reason is proxmox');
same(true, $byIp2['103.112.62.151']['removable'], 'row used only by a VM is removable');
same(7, $byIp2['103.112.63.151']['vm']['server_id'], 'IP on another node reports that node');
same('free', $byIp2['103.112.62.152']['status'], 'IP not on any VM stays free');
same('free', $withProxmox[0]['status'], 'free rows sort first');

$both = PoolStatus::build(
    [['id' => 5, 'ip' => '103.112.62.9', 'ipv6' => '', 'note' => '']],
    ['103.112.62.9' => ['service_id' => 3, 'client_id' => 1, 'domain' => 'a.example', 'status' => 'Active']],
    [],
    ['103.112.62.9' => ['server_id' => 7, 'node' => 'BDIX-Node1', 'vmid' => 1, 'name' => 'x', 'source' => 'VM name']]
);
same('service', $both[0]['reason'], 'service holder takes precedence over Proxmox for the reason');
same(true, $both[0]['removable'], 'manual row held by a service is still removable (list edit only)');

echo "\n{$passed} passed, {$failures} failed\n";
exit($failures === 0 ? 0 : 1);
