<?php

declare(strict_types=1);

namespace SnbdIpPool;

/**
 * Turns a pasted vendor list into IPv4 entries, each optionally paired with the IPv6 that follows it.
 *
 * Accepts plain lists ("103.112.62.151", one per line), numbered lists ("1) 103.112.62.151"),
 * and the vendor layout where an IPv6 sits on the line after its IPv4. An IPv6 pairs with the
 * closest preceding IPv4 that has no IPv6 yet.
 */
final class IpParser
{
    /**
     * @return array{entries: list<array{ipv4: string, ipv6: string}>, invalid: list<string>, duplicates: int}
     */
    public static function parse(string $text): array
    {
        $entries = [];
        $seen = [];
        $invalid = [];
        $duplicates = 0;
        $last = null;

        $tokens = preg_split('/[\s,;]+/', $text, -1, PREG_SPLIT_NO_EMPTY) ?: [];
        foreach ($tokens as $raw) {
            $token = self::clean($raw);
            if ($token === '' || preg_match('/^\d+$/', $token) === 1) {
                // Blank or list numbering such as "1" / "2)".
                continue;
            }
            if (preg_match('/\d/', $token) !== 1 || (!str_contains($token, '.') && !str_contains($token, ':'))) {
                // Plain words such as "New IP:" carry no address.
                continue;
            }

            $v4 = filter_var($token, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4);
            if ($v4 !== false) {
                if (isset($seen[$v4])) {
                    $duplicates++;
                    $last = null;
                    continue;
                }
                $seen[$v4] = true;
                $entries[] = ['ipv4' => $v4, 'ipv6' => ''];
                $last = count($entries) - 1;
                continue;
            }

            $v6 = self::canonicalIpv6($token);
            if ($v6 !== null) {
                if ($last !== null && $entries[$last]['ipv6'] === '') {
                    $entries[$last]['ipv6'] = $v6;
                    $last = null;
                } else {
                    $invalid[] = $token . ' (IPv6 with no IPv4 before it)';
                }
                continue;
            }

            $invalid[] = $token;
        }

        return ['entries' => $entries, 'invalid' => $invalid, 'duplicates' => $duplicates];
    }

    /**
     * Every valid IPv4 or IPv6 address in a WHMCS field (dedicatedip / assignedips), canonical form.
     *
     * @return list<string>
     */
    public static function addresses(string $field): array
    {
        $out = [];
        $tokens = preg_split('/[\s,;]+/', $field, -1, PREG_SPLIT_NO_EMPTY) ?: [];
        foreach ($tokens as $raw) {
            $token = self::clean($raw);
            $v4 = filter_var($token, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4);
            if ($v4 !== false) {
                $out[] = $v4;
                continue;
            }
            $v6 = self::canonicalIpv6($token);
            if ($v6 !== null) {
                $out[] = $v6;
            }
        }
        return array_values(array_unique($out));
    }

    public static function clean(string $raw): string
    {
        $token = trim($raw, "()[]{}<>\"'.,");
        return (string) preg_replace('#/(32|128)$#', '', $token);
    }

    public static function canonicalIpv6(string $token): ?string
    {
        if (!str_contains($token, ':') || filter_var($token, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) === false) {
            return null;
        }
        $packed = @inet_pton($token);
        if ($packed === false) {
            return null;
        }
        $text = inet_ntop($packed);
        return $text === false ? null : strtolower($text);
    }
}
