<?php
/**
 * SNBD IP Pool — WHMCS addon module.
 *
 * Keeps the vendor IP list for each BDIX Proxmox node (BDIX-Node1, BDIX-Node2). Admins paste IPs in
 * manually; each address shows as Assigned or Free, derived from live service status. Terminated or
 * cancelled services release their IPs automatically. api.php exposes the free list to the console.
 */

if (!defined('WHMCS')) {
    die('This file cannot be accessed directly');
}

require_once __DIR__ . '/lib/autoload.php';

use SnbdIpPool\AdminPage;
use SnbdIpPool\ConsoleApi;
use SnbdIpPool\Pool;
use SnbdIpPool\Settings;

function snbd_ip_pool_config(): array
{
    return [
        'name' => 'SNBD IP Pool',
        'description' => 'Vendor IP list per BDIX node. Shows each IP as Assigned or Free, releases IPs when '
            . 'services terminate, and serves the free list to the SNBD Console.',
        'version' => '1.0.0',
        'author' => 'SNBD HOST',
        'language' => 'english',
        'fields' => [],
    ];
}

function snbd_ip_pool_activate(): array
{
    try {
        Pool::ensureSchema();
        if (Settings::getSecret('console_secret') === '') {
            Settings::setSecret('console_secret', ConsoleApi::newSecret());
        }
        return ['status' => 'success', 'description' => 'SNBD IP Pool activated.'];
    } catch (\Throwable $e) {
        return ['status' => 'error', 'description' => 'Could not create the IP pool table: ' . $e->getMessage()];
    }
}

function snbd_ip_pool_deactivate(): array
{
    // The manual IP list is business data, so the table is kept on deactivate.
    return ['status' => 'success', 'description' => 'SNBD IP Pool deactivated. Saved IPs were kept.'];
}

function snbd_ip_pool_output(array $vars): void
{
    (new AdminPage())->render($vars);
}
