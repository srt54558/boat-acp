"""Exercise owner OAuth with PKCE and run one real hosted MCP job."""
import argparse
import base64
import hashlib
import http.cookiejar
import json
import re
import secrets
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("--target", choices=["vps", "boat"], default="vps")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--job-id", help="Read back an existing job without starting another")
    options = parser.parse_args()
    origin = options.origin.rstrip("/")
    if urllib.parse.urlsplit(origin).scheme != "https":
        parser.error("Use the deployed HTTPS origin")
    resource = origin + "/mcp"
    callback = origin + "/oauth-test-callback"
    cookies = http.cookiejar.CookieJar()
    client = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPCookieProcessor(cookies))

    def request(path, data=None, form=False, bearer=None, status=200):
        headers = {"User-Agent": "BoatMachinesSmoke/1.0"}
        body = None
        if data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
            body = (urllib.parse.urlencode(data) if form else json.dumps(data)).encode()
        if bearer:
            headers.update({"Authorization": "Bearer " + bearer, "Accept": "application/json, text/event-stream"})
        try:
            response = client.open(urllib.request.Request(origin + path, body, headers), timeout=18)
        except urllib.error.HTTPError as error:
            response = error
        if response.code != status:
            raise RuntimeError(f"{path.split('?')[0]} returned HTTP {response.code}")
        return response

    def json_request(*args, **kwargs):
        return json.load(request(*args, **kwargs))

    discovery = json_request("/.well-known/oauth-protected-resource/mcp")
    assert discovery["resource"] == resource
    assert discovery["authorization_servers"] == [origin + "/"]
    password = subprocess.check_output(
        ["security", "find-generic-password", "-s", "boat-machines-owner", "-w"], text=True
    ).strip()
    client_info = json_request("/register", {
        "client_name": "Hosted MCP smoke test",
        "token_endpoint_auth_method": "none",
        "redirect_uris": [callback],
    }, status=201)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    state = secrets.token_urlsafe(18)
    parameters = {
        "response_type": "code", "client_id": client_info["client_id"], "redirect_uri": callback,
        "code_challenge": challenge, "code_challenge_method": "S256", "state": state,
        "scope": "jobs", "resource": resource,
    }
    html = request("/authorize?" + urllib.parse.urlencode(parameters)).read().decode()
    flow = re.search(r'name="flow" value="([\w-]+)"', html)[1]
    response = request("/owner/login", {"flow": flow, "password": password}, form=True, status=303)
    redirect = urllib.parse.urlsplit(response.headers["Location"])
    assert redirect.geturl().split("?")[0] == callback
    query = urllib.parse.parse_qs(redirect.query)
    assert query["state"] == [state]
    form = {
        "grant_type": "authorization_code", "code": query["code"][0], "redirect_uri": callback,
        "client_id": client_info["client_id"], "code_verifier": verifier, "resource": resource,
    }
    token = json_request("/token", form, form=True)["access_token"]
    request("/token", form, form=True, status=400)
    sequence = 0

    def rpc(method, params):
        nonlocal sequence
        sequence += 1
        result = json_request("/mcp", {
            "jsonrpc": "2.0", "id": sequence, "method": method, "params": params,
        }, bearer=token)
        if "error" in result:
            raise RuntimeError(f"{method} returned JSON-RPC error {result['error']['code']}")
        return result["result"]

    def tool(name, args=None):
        result = rpc("tools/call", {"name": name, "arguments": args or {}})
        if result.get("isError"):
            raise RuntimeError(f"{name}: {result['content'][0]['text']}")
        return result

    assert rpc("initialize", {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "https-smoke-test", "version": "1.0.0"},
    })["serverInfo"]["name"] == "boat-machines"
    names = {item["name"] for item in rpc("tools/list", {})["tools"]}
    assert len(names) == 8
    machines = tool("list_machines")["structuredContent"]["machines"]
    assert any(machine["machineId"] == options.target and machine["online"] for machine in machines)
    print("HTTPS OAuth, one-time code, MCP initialization and machine inventory verified", flush=True)
    boat = options.target == "boat"
    name = "hello.png" if boat else "hello.txt"
    request_id = "https-smoke-" + secrets.token_hex(10)
    arguments = {
        "requestId": request_id,
        "machineId": options.target,
        "projectId": "sandbox" if boat else "demo",
        "instruction": (
            "Build a simple Hello World page in the designated job directory. Use installed headless Chrome to capture its screenshot as hello.png. Do not deploy."
            if boat else "Create the requested hello.txt containing only HELLO_FROM_VPS followed by one newline. Then stop. Stay inside the demo project."
        ),
        "outputs": [name],
    }
    if options.job_id:
        job_id = options.job_id
    else:
        job = tool("start_job", arguments)["structuredContent"]
        assert tool("start_job", arguments)["structuredContent"]["jobId"] == job["jobId"]
        job_id = job["jobId"]
        print("Started", options.target, "job", job_id, flush=True)
    for _ in range(95):
        job = tool("get_job", {"jobId": job_id})["structuredContent"]
        if job["status"] not in {"queued", "running"}:
            break
        time.sleep(2)
    if job["status"] != "completed":
        raise RuntimeError(f"Job ended as {job['status']}: {job['summary']}")
    result = tool("get_artifact", {"jobId": job_id, "name": name})
    item = result["content"][1]
    artifact = base64.b64decode(item["data"] if item["type"] == "image" else item["resource"]["blob"], validate=True)
    assert hashlib.sha256(artifact).hexdigest() == result["structuredContent"]["sha256"]
    assert artifact.startswith(b"\x89PNG\r\n\x1a\n") if boat else artifact == b"HELLO_FROM_VPS\n"
    if options.output:
        with options.output.open("xb") as output:
            output.write(artifact)
    print("Completed", options.target, "and retrieved", name, flush=True)


if __name__ == "__main__":
    run()
