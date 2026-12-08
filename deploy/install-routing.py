"""Install the relay's Nginx vhost and Cloudflare ingress on the origin host."""

import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


ORIGIN = "http://127.0.0.1:8080"
CONFIG = Path("/etc/cloudflared/config.yml")
NGINX = Path("/etc/nginx")


def vhost(host, webhook_paths=("/github/releases", "/github/activity")):
    proxy = """        proxy_pass http://127.0.0.1:4328;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 90s;"""
    locations = "".join(f"""    location = {path} {{
        client_max_body_size 4m;
{proxy}
    }}
""" for path in webhook_paths)
    return f"""server {{
    listen 127.0.0.1:8080;
    server_name {host};
    client_max_body_size 64k;
{locations}    location / {{
{proxy}
    }}
}}
"""


def with_route(original, host):
    block = (
        f"  - hostname: {host}\n"
        f"    service: {ORIGIN}\n"
    )
    if host in original:
        if block in original and original.count(host) == 1:
            return original
        raise SystemExit("Existing hostname rule differs. Review it before continuing.")
    catchall = list(re.finditer(r"^  - service: http_status:404\s*$", original, re.M))
    if len(catchall) != 1:
        raise SystemExit("Cannot identify the tunnel's final catch-all rule.")
    start = catchall[0].start()
    return original[:start] + block + original[start:]


def replace(path, content, mode):
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as file:
            os.fchmod(file.fileno(), mode)
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def run(*command):
    subprocess.run(command, check=True)


def wait_for_origin(host, port=8080, timeout=15):
    # systemctl returns after sending HUP. An old Nginx worker can still
    # serve the default vhost until the master has started its replacements.
    deadline = time.monotonic() + timeout
    while True:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            connection.request("GET", "/ready", headers={"Host": host, "Connection": "close"})
            response = connection.getresponse()
            last = f"HTTP {response.status}"
            if response.status == 200:
                body = json.loads(response.read(1024))
                if isinstance(body, dict) and body.get("ready") is True:
                    return
                last = "HTTP 200 without relay readiness"
        except (OSError, ValueError, http.client.HTTPException) as exc:
            last = type(exc).__name__
        finally:
            connection.close()
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Nginx did not route {host}/ready to the relay ({last})")
        time.sleep(0.2)


def install(host):
    SITE = NGINX / "sites-available" / host
    LINK = NGINX / "sites-enabled" / host
    VHOST = vhost(host)
    old = CONFIG.read_text()
    new = with_route(old, host)
    oldmode = CONFIG.stat().st_mode & 0o777
    if SITE.is_symlink() or (SITE.exists() and not SITE.is_file()):
        raise SystemExit(f"Expected a regular vhost file at {SITE}.")
    previous = SITE.read_bytes() if SITE.exists() else None
    known_templates = (VHOST, vhost(host, ("/github/releases",)), vhost(host, ()))
    if previous is not None and previous not in (template.encode() for template in known_templates):
        raise SystemExit(f"Existing {SITE} differs. Review before continuing.")
    site_mode = SITE.stat().st_mode & 0o777 if previous is not None else 0o644
    if os.path.lexists(LINK) and (not LINK.is_symlink() or LINK.resolve() != SITE):
        raise SystemExit(f"Existing {LINK} points elsewhere.")

    run("curl", "-fsS", "-o", "/dev/null", "--max-time", "5", "http://127.0.0.1:4328/ready")
    changed_site = previous != VHOST.encode()
    changed_link = not LINK.is_symlink()
    tunnel_updated = nginx_reload_attempted = False
    try:
        if changed_site:
            replace(SITE, VHOST, site_mode)
        if changed_link:
            LINK.symlink_to(SITE)
        run("nginx", "-t")
        if changed_site or changed_link:
            nginx_reload_attempted = True
            run("systemctl", "reload", "nginx")
        wait_for_origin(host)
        if new != old:
            if CONFIG.read_text() != old:
                raise RuntimeError("Tunnel config changed during installation")
            replace(CONFIG, new, oldmode)
            tunnel_updated = True
            run("cloudflared", "tunnel", "--config", str(CONFIG), "ingress", "validate")
            run("systemctl", "restart", "cloudflared")
        run("systemctl", "is-active", "cloudflared")
    except BaseException:
        if tunnel_updated and CONFIG.read_text() == new:
            replace(CONFIG, old, oldmode)
            subprocess.run(["systemctl", "restart", "cloudflared"])
        if changed_link:
            LINK.unlink(missing_ok=True)
        if changed_site and SITE.is_file() and SITE.read_bytes() == VHOST.encode():
            if previous is None:
                SITE.unlink()
            else:
                replace(SITE, previous.decode(), site_mode)
        if nginx_reload_attempted:
            subprocess.run(["systemctl", "reload", "nginx"])
        raise
    print(f"Routing ready for {host}. Add the DNS route to the matching tunnel.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hostname", required=True)
    host = parser.parse_args().hostname
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.impl1113\.dev", host):
        parser.error("Expected one lowercase DNS label under impl1113.dev")
    if os.getuid() != 0:
        sys.exit("Run this reviewed script on the origin host with sudo python3.")
    with open("/run/lock/arlo-relay-routing.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        install(host)
