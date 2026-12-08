<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * Addons > SNBD IP Pool: one tab per BDIX node, add-by-paste, remove unheld IPs, Proxmox sync and
 * the console API secret.
 */
final class AdminPage
{
    public function render(array $vars): void
    {
        $link = (string) ($vars['modulelink'] ?? 'addonmodules.php?module=snbd_ip_pool');
        $flash = [];
        $errors = [];
        $newSecret = null;
        $serverId = (int) ($_REQUEST['server'] ?? 0);
        $action = (string) ($_POST['snbd_ip_pool_action'] ?? '');

        Pool::ensureSchema();

        if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
            if (!$this->csrfValid()) {
                $errors[] = 'Your session token expired. Reload the page and try again.';
            } elseif ($action === 'add') {
                [$flash, $errors] = $this->handleAdd($serverId);
            } elseif ($action === 'remove') {
                [$flash, $errors] = $this->handleRemove($serverId);
            } elseif ($action === 'sync') {
                Inventory::refreshStale(Pool::nodeRows(), true);
                $flash[] = 'Synced VM lists from Proxmox.';
            } elseif ($action === 'rotate') {
                if (($_POST['confirm_rotate'] ?? '') !== 'yes') {
                    $errors[] = 'Tick the confirmation box to rotate the console secret.';
                } else {
                    $newSecret = ConsoleApi::newSecret();
                    Settings::setSecret('console_secret', $newSecret);
                }
            }
        }

        $servers = Pool::nodeRows();
        // Re-sync stale nodes (older than Inventory::MAX_AGE) so the table reflects Proxmox now.
        Inventory::refreshStale($servers);

        $nodes = Pool::nodes();
        $node = $serverId > 0 ? Pool::node($serverId) : null;

        $h = static fn ($v): string => htmlspecialchars((string) $v, ENT_QUOTES, 'UTF-8');

        echo '<h2>BDIX IP Pool</h2>';
        echo '<p>Assigned means a service holds the IP, or a VM on a BDIX node uses it (checked on Proxmox). '
            . 'Free means neither. Terminated or cancelled services release their IPs automatically.</p>';

        foreach ($flash as $message) {
            echo '<div class="alert alert-success">' . $h($message) . '</div>';
        }
        foreach ($errors as $message) {
            echo '<div class="alert alert-danger">' . $h($message) . '</div>';
        }

        echo '<ul class="nav nav-tabs">';
        foreach ($nodes as $n) {
            $active = $node !== null && $node->id === $n->id ? ' class="active"' : '';
            echo '<li' . $active . '><a href="' . $h($link . '&server=' . $n->id) . '">' . $h($n->name) . '</a></li>';
        }
        echo '</ul>';

        if ($nodes === []) {
            echo '<div class="alert alert-warning">No BDIX nodes found. Add a server with module puqProxmoxKVM or pvewhmcs.</div>';
        } elseif ($node === null) {
            echo '<p>Pick a node above.</p>';
        } else {
            $this->renderNode($node, $link, $h);
        }

        $this->renderConsoleApi($link, $h, $newSecret);
    }

    /** @return array{0: list<string>, 1: list<string>} */
    private function handleAdd(int $serverId): array
    {
        $flash = [];
        $errors = [];
        if (Pool::node($serverId) === null) {
            return [[], ['Pick a valid BDIX node first.']];
        }
        $text = (string) ($_POST['ip_list'] ?? '');
        $note = trim((string) ($_POST['note'] ?? ''));
        if (trim($text) === '') {
            return [[], ['Paste at least one IP address.']];
        }

        $parsed = IpParser::parse($text);
        $added = 0;
        $skipped = 0;
        foreach ($parsed['entries'] as $entry) {
            if (Pool::insert($serverId, $entry['ipv4'], $entry['ipv6'], $note, $this->actor())) {
                $added++;
            } else {
                $skipped++;
            }
        }

        if ($added > 0) {
            $flash[] = 'Added ' . $added . ' IP' . ($added === 1 ? '' : 's') . '.';
        }
        if ($skipped > 0 || $parsed['duplicates'] > 0) {
            $total = $skipped + $parsed['duplicates'];
            $flash[] = $total . ' already in the list or repeated in the paste, skipped.';
        }
        if ($parsed['invalid'] !== []) {
            $shown = array_slice($parsed['invalid'], 0, 10);
            $errors[] = 'Could not read: ' . implode(', ', $shown) . (count($parsed['invalid']) > 10 ? ', …' : '');
        }
        if ($added === 0 && $parsed['invalid'] === []) {
            $errors[] = 'No new IP addresses found in the paste.';
        }
        return [$flash, $errors];
    }

    /** @return array{0: list<string>, 1: list<string>} */
    private function handleRemove(int $serverId): array
    {
        $id = (int) ($_POST['pool_id'] ?? 0);
        $row = null;
        foreach (Pool::rows($serverId) as $candidate) {
            if (($candidate['pool_id'] ?? null) === $id) {
                $row = $candidate;
                break;
            }
        }
        if ($row === null) {
            return [[], ['That IP is not on this node\'s list.']];
        }
        if (($row['removable'] ?? false) !== true) {
            return [[], [$row['ip'] . ' cannot be removed from the list.']];
        }
        Pool::delete($serverId, $id);
        return [['Removed ' . $row['ip'] . '.'], []];
    }

    private function renderNode(object $node, string $link, callable $h): void
    {
        $rows = Pool::rows($node->id);
        $counts = PoolStatus::counts($rows);
        $base = $link . '&server=' . $node->id;
        $state = Pool::loadInventory($node->id);

        echo '<h3>' . $h($node->name) . '</h3>';
        $this->renderSyncBanner($node, $state, $base, $h);

        echo '<p><span class="label label-success">Free ' . $counts['free'] . '</span> '
            . '<span class="label label-warning">Assigned ' . $counts['assigned'] . '</span> '
            . '<span class="label label-default">Total ' . $counts['total'] . '</span></p>';

        echo '<form method="post" action="' . $h($base) . '" class="form-inline" style="margin-bottom:20px">'
            . '<input type="hidden" name="token" value="' . $h($this->csrfToken()) . '">'
            . '<input type="hidden" name="snbd_ip_pool_action" value="add">'
            . '<div class="form-group"><label>Paste IPs (one per line; IPv6 may follow its IPv4)</label><br>'
            . '<textarea name="ip_list" rows="6" cols="60" class="form-control" placeholder="103.112.62.151&#10;2001:df1:194::62:151&#10;103.112.63.151"></textarea></div>'
            . ' <div class="form-group"><label>Note (optional)</label><br>'
            . '<input type="text" name="note" maxlength="255" class="form-control" placeholder="Vendor batch, date"></div>'
            . ' <button type="submit" class="btn btn-primary">Add to pool</button>'
            . '</form>';

        echo '<table class="datatable table table-striped">'
            . '<thead><tr><th>IPv4</th><th>IPv6</th><th>Status</th><th>Used by</th><th>Domain</th>'
            . '<th>Source</th><th></th></tr></thead><tbody>';
        if ($rows === []) {
            echo '<tr><td colspan="7">No IPs yet. Paste the vendor list above.</td></tr>';
        }
        foreach ($rows as $row) {
            $holder = $row['holder'] ?? null;
            $vm = $row['vm'] ?? null;
            $last = $row['last'] ?? null;
            $svc = $holder ?? $last;

            $statusLabel = $row['status'] === 'free'
                ? '<span class="label label-success">Free</span>'
                : '<span class="label label-warning">Assigned</span>';

            $usedBy = '—';
            if ($holder !== null) {
                $usedBy = 'Service <a href="clientsservices.php?id=' . (int) $holder['service_id'] . '">#'
                    . (int) $holder['service_id'] . '</a> <small>(' . $h($holder['status']) . ')</small>';
            } elseif ($vm !== null) {
                $usedBy = 'VM ' . (int) $vm['vmid'] . ' on ' . $h($vm['node']) . ' <small>(' . $h($vm['source']) . ')</small>';
                if ((int) $vm['server_id'] !== $node->id) {
                    $usedBy .= ' <span class="label label-danger">on another node</span>';
                }
            } elseif ($last !== null) {
                $usedBy = '<small>last: service #' . (int) $last['service_id'] . ' (' . $h($last['status']) . ')</small>';
            }

            $action = '';
            if ($row['removable'] ?? false) {
                $action = '<form method="post" action="' . $h($base) . '" style="margin:0">'
                    . '<input type="hidden" name="token" value="' . $h($this->csrfToken()) . '">'
                    . '<input type="hidden" name="snbd_ip_pool_action" value="remove">'
                    . '<input type="hidden" name="pool_id" value="' . (int) $row['pool_id'] . '">'
                    . '<button type="submit" class="btn btn-danger btn-xs" onclick="return confirm(\'Remove this IP from the pool list? The service or VM is not changed.\')">Remove</button></form>';
            }
            $source = match ($row['source']) {
                'pool' => 'Added by hand',
                'released' => 'Released from service',
                default => 'Added by hand, service released',
            };
            echo '<tr><td>' . $h($row['ip']) . '</td><td><small>' . $h($row['ipv6']) . '</small></td>'
                . '<td>' . $statusLabel . '</td><td>' . $usedBy . '</td>'
                . '<td>' . $h($svc['domain'] ?? '') . '</td><td><small>' . $h($source)
                . ($row['note'] !== '' ? ' · ' . $h($row['note']) : '') . '</small></td>'
                . '<td>' . $action . '</td></tr>';
        }
        echo '</tbody></table>';

        $this->renderVmList($node, $state, $h);
    }

    /** @param ?array<string, mixed> $state */
    private function renderSyncBanner(object $node, ?array $state, string $base, callable $h): void
    {
        $sync = '<form method="post" action="' . $h($base) . '" class="form-inline" style="display:inline">'
            . '<input type="hidden" name="token" value="' . $h($this->csrfToken()) . '">'
            . '<input type="hidden" name="snbd_ip_pool_action" value="sync">'
            . '<button type="submit" class="btn btn-default btn-sm">Sync from Proxmox now</button></form>';

        if ($state === null || $state['synced_at'] === null) {
            echo '<div class="alert alert-warning">Proxmox has not been read yet. ' . $sync . '</div>';
            return;
        }
        if ($state['good'] === null) {
            echo '<div class="alert alert-danger">Proxmox could not be read: ' . $h($state['error'])
                . ' IPs on this node are not verified. ' . $sync . '</div>';
            return;
        }
        $failed = !$state['ok'];
        $class = $failed ? 'alert-warning' : 'alert-info';
        $message = $failed
            ? 'Last sync failed (' . $h($state['error']) . '). Showing the last good read from ' . $h((string) $state['good_at']) . '.'
            : 'Proxmox read ' . $h((string) $state['good_at']) . ', ' . count($state['good']['vms'] ?? []) . ' VMs on '
                . $h(implode(', ', $state['good']['pve_nodes'] ?? [])) . '.'
                . ($state['error'] !== '' ? ' ' . $h($state['error']) : '');
        echo '<div class="alert ' . $class . '">' . $message . ' ' . $sync . '</div>';
    }

    /** @param ?array<string, mixed> $state */
    private function renderVmList(object $node, ?array $state, callable $h): void
    {
        echo '<h4>VMs on ' . $h($node->name) . ' (from Proxmox)</h4>';
        $vms = $state['good']['vms'] ?? [];
        if ($vms === []) {
            echo '<p><small>No VM list yet.</small></p>';
            return;
        }
        echo '<table class="table table-condensed"><thead><tr><th>VMID</th><th>Name</th><th>Status</th>'
            . '<th>IP addresses</th></tr></thead><tbody>';
        foreach ($vms as $vm) {
            $ips = [];
            foreach ($vm['ips'] ?? [] as $addr) {
                $ips[] = $h($addr['ip']) . ' <small>(' . $h($addr['source']) . ')</small>';
            }
            echo '<tr><td>' . (int) $vm['vmid'] . '</td><td>' . $h($vm['name']) . '</td><td>' . $h($vm['status'])
                . '</td><td>' . ($ips === [] ? '<small>none found</small>' : implode('<br>', $ips)) . '</td></tr>';
        }
        echo '</tbody></table>';
    }

    private function renderConsoleApi(string $link, callable $h, ?string $newSecret): void
    {
        $secret = Pool::consoleSecret();
        $url = $this->systemUrl() . 'modules/addons/snbd_ip_pool/api.php';

        echo '<hr><h3>Console API</h3>';
        echo '<p>The console reads the free list from <code>' . $h($url) . '</code> (POST JSON '
            . '<code>{"server_id": 7}</code>, headers <code>X-Pool-Ts</code> and <code>X-Pool-Sig</code>, '
            . 'signature = HMAC-SHA256 of "timestamp newline body").</p>';
        if ($newSecret !== null) {
            echo '<div class="alert alert-info">New console secret (shown once, copy it now): <code>' . $h($newSecret) . '</code></div>';
        }
        echo '<p>Secret: ' . ($secret !== '' ? '<code>set, ends ' . $h(substr($secret, -4)) . '</code>' : '<span class="label label-danger">not set</span>') . '</p>';
        echo '<form method="post" action="' . $h($link) . '" class="form-inline">'
            . '<input type="hidden" name="token" value="' . $h($this->csrfToken()) . '">'
            . '<input type="hidden" name="snbd_ip_pool_action" value="rotate">'
            . '<label><input type="checkbox" name="confirm_rotate" value="yes"> I understand the console must be updated with the new secret</label> '
            . '<button type="submit" class="btn btn-default">Rotate console secret</button></form>';
    }

    private function systemUrl(): string
    {
        $url = (string) \WHMCS\Database\Capsule::table('tblconfiguration')
            ->where('setting', 'SystemURL')->value('value');
        return rtrim($url, '/') . '/';
    }

    private function actor(): string
    {
        return (string) ($_SESSION['adminid'] ?? '') === '' ? 'admin' : 'admin#' . (int) $_SESSION['adminid'];
    }

    private function csrfToken(): string
    {
        return function_exists('generate_token') ? (string) \call_user_func('generate_token', 'plain') : '';
    }

    private function csrfValid(): bool
    {
        if (!function_exists('check_token')) {
            return false;
        }
        try {
            \call_user_func('check_token', 'WHMCS.admin.default');
            return true;
        } catch (\Throwable $e) {
            return false;
        }
    }
}
