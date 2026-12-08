<?php

declare(strict_types=1);

namespace SnbdIpPool;

use WHMCS\Database\Capsule;

/**
 * Addon settings stored in tbladdonmodules (module = snbd_ip_pool).
 */
final class Settings
{
    public static function get(string $name): string
    {
        $value = Capsule::table('tbladdonmodules')
            ->where('module', Pool::MODULE)->where('setting', $name)->value('value');
        return $value === null ? '' : (string) $value;
    }

    /** Secrets are stored with WHMCS encrypt() when available, like the bridge's shared secret. */
    public static function getSecret(string $name): string
    {
        $stored = self::get($name);
        if ($stored === '' || !function_exists('decrypt')) {
            return $stored;
        }
        return (string) \call_user_func('decrypt', $stored);
    }

    public static function setSecret(string $name, string $value): void
    {
        self::set($name, function_exists('encrypt') ? (string) \call_user_func('encrypt', $value) : $value);
    }

    public static function set(string $name, string $value): void
    {
        $exists = Capsule::table('tbladdonmodules')
            ->where('module', Pool::MODULE)->where('setting', $name)->exists();
        if ($exists) {
            Capsule::table('tbladdonmodules')
                ->where('module', Pool::MODULE)->where('setting', $name)->update(['value' => $value]);
            return;
        }
        Capsule::table('tbladdonmodules')->insert([
            'module' => Pool::MODULE,
            'setting' => $name,
            'value' => $value,
        ]);
    }
}
