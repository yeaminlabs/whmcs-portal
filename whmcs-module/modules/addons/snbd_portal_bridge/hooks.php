<?php
/**
 * SNBD Portal Bridge — WHMCS hooks.
 *
 * AdminAreaClientSummaryActionLinks: adds a "Login to Portal" button to the WHMCS admin
 * client profile page. Clicking it signs the admin into the portal as that client
 * via a time-limited HMAC token (same portal-sso scheme the portal uses for /auth/sso).
 */

declare(strict_types=1);

if (!defined('WHMCS')) {
    die('This file cannot be accessed directly');
}

use WHMCS\Database\Capsule;

require_once __DIR__ . '/lib/autoload.php';

add_hook('AdminAreaClientSummaryActionLinks', 1, function (array $vars): array {
    $clientId = (int) ($vars['userid'] ?? 0);
    if ($clientId <= 0) {
        return [];
    }

    // Load addon settings from DB
    $settings = Capsule::table('tbladdonmodules')
        ->where('module', 'snbd_portal_bridge')
        ->get(['setting', 'value'])
        ->pluck('value', 'setting')
        ->toArray();

    $portalUrl = rtrim(trim((string) ($settings['portal_url'] ?? '')), '/');
    if ($portalUrl === '') {
        return [];
    }

    $rawSecret = trim((string) ($settings['shared_secret'] ?? ''));
    if (strlen($rawSecret) < 32) {
        return [];
    }

    // Decrypt if stored encrypted (WHMCS password field)
    $secret = $rawSecret;
    if (function_exists('decrypt')) {
        try {
            $plain = (string) \call_user_func('decrypt', $rawSecret);
            if (strlen($plain) >= 32) {
                $secret = $plain;
            }
        } catch (\Throwable $e) {
            // fall through to raw value
        }
    }

    // Build signed token matching portal-sso.js issue() logic:
    // payload = clientId|expires|nonce|next  signed with HMAC-SHA256
    $expires = time() + 120;
    $nonce   = bin2hex(random_bytes(18));
    $next    = '/dashboard';
    $payload = implode('|', [(string) $clientId, (string) $expires, $nonce, $next]);
    $signature = hash_hmac('sha256', $payload, $secret);

    $url = $portalUrl . '/admin/impersonate?' . http_build_query([
        'clientId'  => $clientId,
        'expires'   => $expires,
        'nonce'     => $nonce,
        'next'      => $next,
        'signature' => $signature,
    ]);

    $escaped = htmlspecialchars($url, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');

    return [
        '<a href="' . $escaped . '" target="_blank" rel="noopener" class="btn btn-default btn-sm">'
            . '<i class="fas fa-eye"></i> Login to Portal'
            . '</a>',
    ];
});

/**
 * Closing or deleting a client removes that client's Google tokens from the portal at once.
 * The portal endpoint is signed with the shared secret and fails closed without it. A failure
 * is logged, not raised, so it never blocks the WHMCS action itself.
 */
// PreDeleteClient runs immediately before a client is deleted (ClientDelete is deprecated
// since WHMCS 8.0). ClientClose runs after a client is closed. Both supply userid.
foreach (['ClientClose', 'PreDeleteClient'] as $snbdPurgeHook) {
    add_hook($snbdPurgeHook, 1, function (array $vars): void {
        $clientId = (int) ($vars['userid'] ?? 0);
        if ($clientId <= 0) {
            return;
        }
        $settings = Capsule::table('tbladdonmodules')
            ->where('module', 'snbd_portal_bridge')
            ->get(['setting', 'value'])
            ->pluck('value', 'setting')
            ->toArray();
        $portalUrl = rtrim(trim((string) ($settings['portal_url'] ?? '')), '/');
        $secret = \SnbdPortalBridge\Settings::secret($settings);
        $result = \SnbdPortalBridge\GooglePurge::send(
            $portalUrl,
            $clientId,
            $secret,
            time(),
            [\SnbdPortalBridge\GooglePurge::class, 'curlPost']
        );
        if (!$result['ok']) {
            logActivity('SNBD Portal Bridge: Google token purge not confirmed for client ' . $clientId . ' (' . $result['error'] . ')');
        }
    });
}
