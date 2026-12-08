"""Issue a single-question, 15-minute credential and save an age-encrypted attachment."""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import subprocess


# Run as the service account over SSH. Only a digest goes to the host.
INSTALL = """
import fcntl, json, os, sys, tempfile, time
from pathlib import Path
os.umask(0o077)
directory = Path.home() / '.local/state/arlo-relay'
target = directory / 'test-grant.json'
grant = json.load(sys.stdin)
with (directory / '.test-grant.lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    now = time.time_ns() // 1_000_000
    if target.exists() and json.loads(target.read_text())['expiresAt'] > now:
        sys.exit('A test credential is still active; wait for expiry or revoke it first.')
    grant.update(issuedAt=now, expiresAt=now + 900_000)
    fd, stage = tempfile.mkstemp(dir=directory)
    try:
        with os.fdopen(fd, 'w') as file:
            json.dump(grant, file)
            file.flush()
            os.fsync(file.fileno())
        os.replace(stage, target)
    finally:
        Path(stage).unlink(missing_ok=True)
    print(grant['expiresAt'])
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh-host", required=True)
    parser.add_argument("--recipient", required=True)
    parser.add_argument("--channel-id", required=True)
    parser.add_argument("--question", required=True)
    parser.add_argument("--answer", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--verify-production", action="store_true",
                        help="Check the new credential against discord.impl1113.dev over HTTPS")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", args.ssh_host):
        parser.error("Specify an SSH host alias")
    if not re.fullmatch(r"\d{17,20}", args.channel_id):
        parser.error("Invalid Discord channel ID")
    if not 1 <= len(args.question.strip()) <= 2000 or not 1 <= len(args.answer.strip()) <= 2000:
        parser.error("Use a short, non-empty test question and answer")

    token = "arlo_test_" + secrets.token_hex(32)
    grant = dict(sha256=hashlib.sha256(token.encode()).hexdigest(),
                 channelId=args.channel_id, question=args.question, answer=args.answer)
    os.umask(0o077)
    # Keep a recoverable encrypted copy even if SSH drops after installation.
    with args.output.open("xb") as ciphertext:
        try:
            subprocess.run(["age", "--armor", "--recipient", args.recipient],
                           input=(token + "\n").encode(), stdout=ciphertext, check=True)
            ciphertext.flush()
            os.fsync(ciphertext.fileno())
        except BaseException:
            args.output.unlink(missing_ok=True)
            raise
    result = subprocess.run(["ssh", args.ssh_host, "python3 -c " + shlex.quote(INSTALL)],
                            input=json.dumps(grant), text=True, capture_output=True)
    if result.returncode:
        raise SystemExit(result.stderr.strip() or "SSH installation did not confirm success")
    if args.verify_production:
        for method, path, body, expected in [
            ("GET", "/pending", None, 200),
            ("GET", "/search?scope=qna&q=test", None, 403),
            ("POST", "/announce", "{}", 403),
            ("POST", "/reply", '{"request_id":"0","answer":"test"}', 403),
        ]:
            connection = http.client.HTTPSConnection("discord.impl1113.dev", timeout=10)
            try:
                connection.request(method, path, body, {"Authorization": "Bearer " + token,
                                                       "Content-Type": "application/json"})
                response = connection.getresponse()
                if response.status != expected:
                    raise SystemExit(f"Live check failed: {path} returned HTTP {response.status}")
                if path == "/pending":
                    rows = json.load(response)["requests"]
                    if len(rows) > 1 or any(row["question"] != args.question for row in rows):
                        raise SystemExit("Unexpected pending queue scope")
                print(f"{method} {path}: HTTP {response.status}")
            finally:
                connection.close()
    print(json.dumps({"file": str(args.output), "expiresAt": int(result.stdout)}))


if __name__ == "__main__":
    main()
