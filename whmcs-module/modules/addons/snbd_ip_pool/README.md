# SNBD IP Pool (WHMCS addon)

Keeps the vendor IP list for each BDIX Proxmox node (`BDIX-Node1`, `BDIX-Node2`, any server with module
`puqProxmoxKVM` or `pvewhmcs`). Admins paste IPs in; every address shows as **Free** or **Assigned**.

## Rules

- **Assigned** while any service holds the IP in status `Pending`, `Active` or `Suspended`
  (checked in `tblhosting.dedicatedip` and `tblhosting.assignedips`, on any server), **or** a VM on any
  BDIX node uses it. VM usage comes from Proxmox: cloud-init `ipconfigN`, the guest agent on running VMs,
  and the VM name when it starts with the vendor octets (`63.151-…`, `62-120-…`). Name matches are weaker,
  but they count as in use so a free IP is never handed out while a VM name claims it.
- **Free** otherwise. A service that is `Terminated`, `Cancelled`, `Fraud` or `Completed` releases its IP
  automatically. The IP then appears in the node's list as Free with the released service as its source.
  Nothing has to sync.
- Removing a manually added IP only edits the list. It never changes a service or a VM.
- Proxmox is read with the node's existing API token (GET only). Each node is re-read when its cache is
  older than 10 minutes, or on **Sync from Proxmox now**. If a read fails, the last good read is kept and
  the banner says so.
- Status is calculated on every page load, never stored, so it cannot drift from WHMCS.

## Pasting IPs

One address per line, or separated by commas, spaces or semicolons. Numbering such as `1)` is ignored.
An IPv6 pairs with the closest IPv4 above it that has no IPv6 yet, so the vendor layout works as is:

```
1)  103.112.62.151
2001:df1:194::62:151
2)  103.112.63.151
2001:df1:194::63:151
```

Duplicates are skipped. Anything that is not a valid address is listed back to you.

## Install

1. Copy this folder to `modules/addons/snbd_ip_pool/` in the WHMCS root.
2. Setup > Addon Modules > **SNBD IP Pool** > Activate. Activation creates `mod_snbd_ip_pool` and
   generates the console secret.
3. Give your admin role access under the addon's Configure screen.
4. Addons > SNBD IP Pool > pick a node tab, then paste the vendor list.

Deactivating keeps the saved IPs.

## Console API

`POST modules/addons/snbd_ip_pool/api.php` with JSON body `{"server_id": 7}`.

Headers:

- `X-Pool-Ts`: unix time in seconds (accepted within ±120 s)
- `X-Pool-Sig`: `HMAC-SHA256(console_secret, ts + "\n" + body)`, hex

Response (200):

```json
{"ok": true, "server_id": 7, "node": "BDIX-Node1",
 "counts": {"free": 2, "assigned": 1, "total": 3},
 "free": [{"ip": "103.112.62.151", "ipv6": "2001:df1:194::62:151", "source": "pool"}]}
```

Errors: `401 unauthorized`, `400 server_id_required`, `404 unknown_node`, `405`, `413`.

The endpoint is read-only. It does not reserve an IP. A console that creates VPS should claim an IP at the
moment of creation, and that claim endpoint is not built yet.

The console secret is shown on the addon page only. It is stored encrypted with WHMCS `encrypt()`.
Rotate it there and update the console to match.

## Tests

```sh
php tests/ip_pool/run.php
```

Covers the parser (vendor layout, duplicates, invalid input), status derivation (released IPs, manual IPs,
IPv6 holders) and the HMAC check. The WHMCS database paths (`Pool`, `AdminPage`, `api.php`) need a live
WHMCS to exercise.
