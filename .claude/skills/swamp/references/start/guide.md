# swamp start from another machine

Use this when someone wants the `swamp start` page on a machine other than the
one it runs on: a laptop reaching a desktop over Tailscale, a LAN or a VPN. On
the same machine none of this is needed: `swamp start` opens on loopback.

## What has to be true

- The guided flow is on: run with `SWAMP_EXPERIMENTAL_FLOW=1`. The flags below
  are hidden from `--help` while it is experimental.
- The machine running `swamp start` is signed in to swamp-club as a person
  (`swamp auth login`). A collective API key has no person to match, so remote
  sign-in refuses everyone.
- The page is served over **HTTPS**. Only then does start ask the browser to
  sign in, and only a signed-in browser gets the terminal in the page.

How start treats each page:

| Page reached from                         | Sign-in            | Terminal in the page | Agents launch           |
| ----------------------------------------- | ------------------ | -------------------- | ----------------------- |
| This machine, no proxy                    | none               | yes                  | in the page             |
| Another machine over plain HTTP           | none               | no                   | in a window on the host |
| Another machine over HTTPS, signed in     | the host's account | yes                  | in the page             |
| Another machine over HTTPS, other account | refused            | no                   | nothing                 |

Start decides "this machine" from the connection, not the Host header. With
`--trusted-hosts` a proxy sits in front, so no page counts as this machine's:
browse to the HTTPS name and sign in, even on the host.

## Pick a route

- **A proxy in front** (Tailscale Serve, Caddy): start stays on loopback and the
  proxy renews the certificate. Prefer this.
- **start holds the certificate** (`--cert-file`, `--key-file`): no extra
  process, but you renew the certificate and restart start.

## Route 1: a TLS proxy in front

Start on loopback on a fixed port, and name the address the browser will use:

```sh
SWAMP_EXPERIMENTAL_FLOW=1 swamp start --no-browser --port 8765 \
  --trusted-hosts studio.tail1234.ts.net
```

Then put HTTPS in front of that port.

**Tailscale Serve** (the tailnet only; needs HTTPS certificates turned on in the
tailnet's admin console):

```sh
tailscale serve --bg 8765
tailscale serve status   # shows https://studio.tail1234.ts.net/ -> 127.0.0.1:8765
```

**Caddy** (a public or LAN name Caddy can get a certificate for):

```text
studio.example.com {
  reverse_proxy 127.0.0.1:8765
}
```

Open the `https://` link start prints for the trusted host. The proxy must pass
the browser's Host through, as Tailscale Serve and Caddy do; a proxy that
rewrites Host to `127.0.0.1` makes start refuse the page.

## Route 2: start serves HTTPS itself

Bind the address the other machine reaches (the Tailscale `100.x` address, or a
LAN address) rather than `0.0.0.0`, so only that network can reach it.

**A Tailscale certificate:**

```sh
tailscale cert studio.tail1234.ts.net   # writes studio.tail1234.ts.net.crt and .key
SWAMP_EXPERIMENTAL_FLOW=1 swamp start --no-browser \
  --host "$(tailscale ip -4)" --port 8765 \
  --cert-file studio.tail1234.ts.net.crt \
  --key-file studio.tail1234.ts.net.key \
  --trusted-hosts studio.tail1234.ts.net
```

Browse to `https://studio.tail1234.ts.net:8765/` with the token from the printed
link. List the certificate's name in `--trusted-hosts`, or start refuses that
Host. Tailscale certificates last about 90 days: run `tailscale cert` again and
restart start. They are published in Certificate Transparency logs, so the
machine name becomes public.

**mkcert on a LAN** (no public name):

```sh
mkcert -install                       # on the host
mkcert 192.168.1.20 studio.local      # writes 192.168.1.20+1.pem and -key.pem
SWAMP_EXPERIMENTAL_FLOW=1 swamp start --no-browser --host 192.168.1.20 \
  --port 8765 --cert-file 192.168.1.20+1.pem --key-file 192.168.1.20+1-key.pem
```

The browser machine must trust mkcert's root: copy `rootCA.pem` from
`mkcert -CAROOT` on the host and add it to that machine's trust store (Keychain
Access on macOS, `certutil` on Windows). Never share `rootCA-key.pem`.

**A public name** (Let's Encrypt through `certbot` or `lego`): pass the
`fullchain.pem` as `--cert-file` and `privkey.pem` as `--key-file`, and the name
in `--trusted-hosts`.

## Signing in

1. Open the printed `https://` link on the other machine.
2. The page says "Sign in to use this page here". Choose **Sign in with
   swamp-club**; it shows a code and a link.
3. Approve the code on swamp-club as the account the host is signed in as.
4. The page opens. Start signs the swamp-club session it was given out at once;
   the page keeps its own session until it is idle for 12 hours or start stops.

## Check it worked

- The printed link starts with `https://`, and start warns that other machines
  are asked to sign in (not that the link is unencrypted).
- The sign-in screen appears on the other machine, and after approval the page
  loads.
- Launching an agent opens it in the page's terminal, not in a window on the
  host.

## When it does not work

| What you see                                               | Why, and what to do                                                                                   |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `Misdirected request` / 421 naming a host                  | That Host is not trusted: add it to `--trusted-hosts`.                                                |
| No sign-in screen, and agents open in a window on the host | The page is plain HTTP. Use one of the routes above and browse to `https://`.                         |
| "This page belongs to ada. You signed in as eve."          | Approve the code as the host's account, or `swamp auth login` on the host as the right person.        |
| "This machine is not signed in to swamp-club as a person"  | Run `swamp auth login` on the host; unset `SWAMP_API_KEY` if it holds a collective key.               |
| The browser warns about the certificate                    | The name or address in the bar is not on the certificate, or its root is not trusted on this machine. |
| The page stopped working after weeks                       | The certificate expired: renew it (`tailscale cert`, `certbot renew`) and restart start.              |
| The page is the old one, with no guided flow               | `SWAMP_EXPERIMENTAL_FLOW=1` was not set when start ran.                                               |

## Do not

- Do not use `tailscale funnel` for it: that publishes the page to the internet.
- Do not bind `--host 0.0.0.0` on a network you do not trust: over plain HTTP
  the link travels unencrypted, and anyone with it can launch agents.
