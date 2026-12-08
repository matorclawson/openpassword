# Optional outbound address filter for the broker

`openpassword-broker-egress.conf` is a systemd drop-in that you may add to the broker unit. It is not installed or
enabled by anything.

**Nothing here has been proved on a systemd host.** The test in this repository only reads the file.

## What it does and does not do

- It denies link-local addresses. A block for private ranges is included, commented out.
- systemd's address filter applies to traffic **in both directions** and to every process of the unit.
- It works with the unit's `DynamicUser=yes`, because it attaches to the unit and not to a user ID.
- It does **not** limit ports and does not restrict the broker to particular providers. A port limit would need a
  firewall rule that follows the unit's changing user ID; none is shipped.

## Before you enable it

- Some clouds put their DNS resolver on a link-local address. Check `resolvectl status` or `/etc/resolv.conf`. If a
  resolver the broker uses is link-local, this drop-in breaks name resolution unless the broker reaches it through a
  local stub on loopback. You can add `IPAddressAllow=<that address>`.
- With the private block uncommented, the broker can no longer reach a model gateway, SSH target, resolver or any
  other service on a private address.
- Some metadata services answer on addresses outside the link-local range, for example an IPv6 unique local address,
  which only the private block covers.
- The filter needs cgroup v2 and BPF support. Where they are missing, systemd may start the unit without it.

## Enable, check, remove

On the server, as the administrator with sudo:

```sh
sudo install -D -m 0644 deploy/egress/openpassword-broker-egress.conf \
  /etc/systemd/system/openpassword-broker.service.d/egress.conf
sudo systemctl daemon-reload
sudo systemctl restart openpassword-broker
```

Check that systemd holds the setting and that the broker still works:

```sh
systemctl show openpassword-broker -p IPAddressDeny
journalctl -u openpassword-broker -n 50 --no-pager
```

The first line shows what is configured, not that packets are dropped. To see the kernel enforce a filter on your
host, pick an address in a denied range that answers without it, and compare these two commands. The first should
connect and the second should fail:

```sh
echo 'url = "http://ADDRESS/"' | sudo systemd-run --wait --pipe -p DynamicUser=yes curl -sS --max-time 5 -K -
echo 'url = "http://ADDRESS/"' | sudo systemd-run --wait --pipe -p DynamicUser=yes -p IPAddressDeny=link-local curl -sS --max-time 5 -K -
```

The address reaches curl on standard input (`-K -` reads curl options from it), not on the systemd-run command line,
where systemd may expand `%` and `$`. That keeps an IPv6 link-local address with a zone index intact, for example:

```sh
echo 'url = "http://[fe80::1%25eth0]/"' | sudo systemd-run --wait --pipe -p DynamicUser=yes curl -sS --max-time 5 -K -
```

Then make one provider call through the broker.

To remove it:

```sh
sudo rm /etc/systemd/system/openpassword-broker.service.d/egress.conf
sudo systemctl daemon-reload
sudo systemctl restart openpassword-broker
```
