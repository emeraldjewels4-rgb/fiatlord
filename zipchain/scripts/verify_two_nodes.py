# Spin up two nodes, mine a couple of blocks on node A, make node B sync, and
# check they end up on the same tip. Exits non-zero if they don't.
#   python scripts/verify_two_nodes.py

import json
import os
import subprocess
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from zipchain import store  # noqa: E402

PY = sys.executable
A_PORT, B_PORT = 5000, 5001
A, B = f"http://127.0.0.1:{A_PORT}", f"http://127.0.0.1:{B_PORT}"


def get(url):
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read().decode())


def post(url, obj):
    data = json.dumps(obj).encode()
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode())


def wait_up(url, tries=40):
    for _ in range(tries):
        try:
            get(url + "/info")
            return True
        except Exception:
            time.sleep(0.25)
    return False


def main():
    # wipe saved chains so the run is repeatable
    for p in (A_PORT, B_PORT):
        cp = store.chain_path(p)
        if os.path.exists(cp):
            os.remove(cp)
    if not store.load_archives_index():
        subprocess.run([PY, os.path.join(ROOT, "admin.py"), "make-samples"], cwd=ROOT, check=True)

    env = {**os.environ, "PYTHONPATH": ROOT}
    a = subprocess.Popen([PY, "node.py", "--port", str(A_PORT), "--peers", B],
                         cwd=ROOT, env=env)
    b = subprocess.Popen([PY, "node.py", "--port", str(B_PORT), "--peers", A],
                         cwd=ROOT, env=env)
    try:
        assert wait_up(A) and wait_up(B), "nodes failed to start"
        post(A + "/nodes/register", {"peers": [B]})
        post(B + "/nodes/register", {"peers": [A]})
        print("both nodes up; mining 2 blocks against node A...")

        subprocess.run([PY, "miner.py", "--node", A, "--loop", "2"], cwd=ROOT, env=env, check=True)

        # node A broadcasts on accept; also pull explicitly to be safe
        get(B + "/nodes/resolve")
        time.sleep(0.5)

        ha = get(A + "/chain")
        hb = get(B + "/chain")
        tip_a = ha["blocks"][-1]["hash"]
        tip_b = hb["blocks"][-1]["hash"]
        print(f"node A height={ha['height']} tip={tip_a[:16]}..")
        print(f"node B height={hb['height']} tip={tip_b[:16]}..")
        ok = ha["height"] == hb["height"] >= 2 and tip_a == tip_b
        print("\nnodes in sync" if ok else "\nnodes did NOT sync")
        sys.exit(0 if ok else 1)
    finally:
        a.terminate()
        b.terminate()


if __name__ == "__main__":
    main()
