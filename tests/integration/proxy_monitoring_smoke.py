"""Persisted bulk/individual monitoring semantics; private namespace runner only."""
import concurrent.futures
import json
import time
import urllib.error
import urllib.request


def client(url, context):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    def request(path="", method="GET", body=None, origin=None):
        req = urllib.request.Request(url + "/api/v1/proxy-lab" + path, method=method,
            headers={"Content-Type": "application/json", "Origin": origin or url},
            data=None if body is None else json.dumps(body).encode())
        try:
            response = opener.open(req, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)
    return request


def until(predicate, description, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(.025)
    raise AssertionError(description)


def payload(name, port, enabled=True):
    return {"name": name, "enable": enabled,
        "yaml": "proxies:\n - {name: 'US " + name + "', type: ss, server: 8.8.8.8, port: " + str(port)
        + ", cipher: aes-128-gcm, password: isolated-fixture-only}\n"}


def prepare_upgrade(url, context, require):
    request = client(url, context)
    fixtures = []
    for name, port, enabled in [("Legacy open", 474, True), ("Legacy closed", 475, False)]:
        code, profile = request("/profiles", "POST", payload(name, port, enabled))
        assert code == 200, profile
        fixtures.append((profile["id"], name))
    settings = request()[1]["monitoring"]
    code, result = request("/monitoring", "PUT", {"enabled": False, "expected_revision": settings["revision"], "confirmed": True})
    assert code == 200, result
    flags = [p["enabled"] for p in request()[1]["profiles"]]
    require(any(flags) and not result["monitoring"]["enabled"], "legacy paused master retains a saved on choice before upgrade")
    return fixtures


def verify_upgrade(url, context, fixtures, require):
    request = client(url, context)
    status = request()[1]
    settings = status["monitoring"]
    require(not settings["enabled"] and not settings["local_enabled"] and not settings["default_enabled"]
        and all(not p["enabled"] for p in status["profiles"]),
        "schema upgrade converts an effective legacy pause into closed children without starting saved choices")
    for identity, name in fixtures:
        code, result = request("/profiles/" + identity, "DELETE",
            {"expected_name": name, "expected_revision": 1, "confirmation": name})
        assert code == 200, result


def exercise(root, url, context, require):
    request = client(url, context)
    original = request()[1]
    fixtures = []
    def read():
        code, value = request()
        assert code == 200, value
        return value
    def bulk(enabled):
        settings = read()["monitoring"]
        code, value = request("/monitoring", "PUT", {"enabled": enabled, "expected_revision": settings["revision"], "confirmed": True})
        assert code == 200, value
        return value
    def local(enabled):
        settings = read()["monitoring"]
        code, value = request("/local/monitoring", "PUT", {"enabled": enabled, "expected_revision": settings["revision"]})
        assert code == 200, value
        return value
    def single(identity, enabled):
        status = read()
        profile = next(p for p in status["profiles"] if p["id"] == identity)
        code, value = request("/profiles/" + identity, "PUT", {"enabled": enabled, "expected_revision": profile["revision"],
            "expected_enabled": profile["enabled"], "expected_monitoring_revision": status["monitoring"]["revision"]})
        assert code == 200, value
        return value
    def create(name, port):
        code, value = request("/profiles", "POST", payload(name, port))
        assert code == 200, value
        fixtures.append((value["id"], name))
        return value
    def remove(item):
        identity, name = item
        code, value = request("/profiles/" + identity, "DELETE",
            {"expected_name": name, "expected_revision": 1, "confirmation": name})
        assert code == 200, value
    settings = original["monitoring"]
    body = {"enabled": False, "expected_revision": settings["revision"]}
    require(request("/monitoring", "PUT", body)[0] == 400
        and request("/monitoring", "PUT", body | {"confirmed": True}, origin="https://foreign.invalid")[0] == 403
        and request("/monitoring", "PUT", body | {"confirmed": True, "expected_revision": -1})[0] == 409
        and read()["monitoring"] == settings,
        "bulk changes require same origin, confirmation and a current control revision")
    bulk(True)
    first = create("Bulk slow fixture", 458)
    second = create("Bulk second fixture", 470)
    identity = first["id"]
    node = request("/profiles/" + identity)[1]["nodes"][0]["id"]
    def probes():
        path = root / "site-events.jsonl"
        return sum(json.loads(line).get("node") == node for line in path.read_text().splitlines()) if path.exists() else 0
    until(lambda: probes() > 0, "Private slow probe did not start")
    old_count = probes()
    single(identity, False)
    until(lambda: identity not in read()["checking_profile_ids"], "Individual pause did not cancel its batch")
    require(not next(p for p in read()["profiles"] if p["id"] == identity)["enabled"]
        and next(p for p in read()["profiles"] if p["id"] == second["id"])["enabled"],
        "an individual pause cancels only that configuration and leaves its peers enabled")
    single(identity, True)
    until(lambda: probes() > old_count, "Individual resume did not resume private checks")
    local(False)
    require(read()["monitoring"]["enabled"] and not read()["monitoring"]["local_enabled"],
        "local website monitoring can be disabled independently")
    bulk(False)
    until(lambda: not read()["checking_profile_ids"], "Bulk off did not cancel in-flight requests")
    count = probes()
    time.sleep(.15)
    status = read()
    require(probes() == count and not status["monitoring"]["enabled"] and not status["monitoring"]["local_enabled"]
        and not status["monitoring"]["default_enabled"] and all(not p["enabled"] for p in status["profiles"]),
        "bulk off closes every child and stops active probes without writing false failures")
    require(request("/profiles/" + identity + "/score", "POST", {"node_ids": [node]})[0] == 409,
        "all-off still blocks new manual scoring")
    paused = create("Imported after bulk off", 471)
    require(not paused["enabled"] and not read()["monitoring"]["enabled"],
        "uploads after all-off are stored closed and do not start monitoring")
    single(identity, True)
    status = read()
    require(status["monitoring"]["enabled"] and not status["monitoring"]["default_enabled"]
        and not status["monitoring"]["local_enabled"] and sum(p["enabled"] for p in status["profiles"]) == 1,
        "an individual on overrides all-off immediately and produces a mixed state")
    mixed = create("Imported while mixed", 472)
    require(not mixed["enabled"] and sum(p["enabled"] for p in read()["profiles"]) == 1,
        "mixed-state uploads inherit the last bulk off instead of the effective any-on gate")
    local(True)
    require(read()["monitoring"]["local_enabled"], "local on can also override a previous bulk off")
    bulk(True)
    single(second["id"], False)
    bulk(True)
    status = read()
    require(status["monitoring"]["enabled"] and status["monitoring"]["local_enabled"]
        and status["monitoring"]["default_enabled"] and all(p["enabled"] for p in status["profiles"]),
        "bulk on from mixed opens every child even though the effective gate was already on")
    single(second["id"], False)
    bulk(False)
    single(identity, True)
    bulk(False)
    require(all(not p["enabled"] for p in read()["profiles"]), "bulk off remains effective after individual overrides")
    # Race each bulk direction with a new import. A stale bulk request must
    # conflict or include that import; it must never report a false success.
    for target, name, port in [(False, "Concurrent off import", 473), (True, "Concurrent on import", 476)]:
        bulk(not target)
        settings = read()["monitoring"]
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            one = pool.submit(client(url, context), "/monitoring", "PUT",
                {"enabled": target, "expected_revision": settings["revision"], "confirmed": True})
            two = pool.submit(client(url, context), "/profiles", "POST", payload(name, port))
            (code, changed), (import_code, imported) = one.result(), two.result()
        assert import_code == 200, imported
        fixtures.append((imported["id"], name))
        if code == 409:
            bulk(target)
        else:
            assert code == 200, changed
        status = read()
        require(all(p["enabled"] == target for p in status["profiles"])
            and status["monitoring"]["local_enabled"] == target and status["monitoring"]["default_enabled"] == target,
            "concurrent upload and bulk " + ("on" if target else "off") + " are serialized with the correct import default")
    stale = read()["monitoring"]
    single(identity, False)
    before = read()
    require(request("/monitoring", "PUT", {"enabled": False, "expected_revision": stale["revision"], "confirmed": True})[0] == 409
        and request("/profiles/" + second["id"], "PUT", {"enabled": False, "expected_revision": 1,
            "expected_enabled": True, "expected_monitoring_revision": stale["revision"]})[0] == 409
        and read()["monitoring"] == before["monitoring"],
        "stale bulk and individual edits cannot undo newer switch decisions")
    bulk(False)
    for item in fixtures[2:]:
        remove(item)
    fixtures = fixtures[:2]
    single(identity, True)
    status = read()
    return {"original": original, "monitoring": status["monitoring"],
        "choices": {p["id"]: p["enabled"] for p in status["profiles"]}, "fixtures": fixtures}


def verify(url, context, saved, require):
    request = client(url, context)
    status = request()[1]
    require(status["monitoring"] == saved["monitoring"]
        and {p["id"]: p["enabled"] for p in status["profiles"]} == saved["choices"],
        "mixed child overrides and the last bulk import default survive real database and platform restarts")
    code, imported = request("/profiles", "POST", payload("After cold restart", 477))
    assert code == 200, imported
    require(not imported["enabled"] and request()[1]["monitoring"]["enabled"],
        "a cold restart keeps new imports off while an individually enabled configuration remains on")
    for identity, name in saved["fixtures"] + [(imported["id"], "After cold restart")]:
        code, value = request("/profiles/" + identity, "DELETE",
            {"expected_name": name, "expected_revision": 1, "confirmation": name})
        assert code == 200, value
    original = saved["original"]
    settings = request()[1]["monitoring"]
    code, result = request("/monitoring", "PUT", {"enabled": original["monitoring"]["default_enabled"],
        "expected_revision": settings["revision"], "confirmed": True})
    assert code == 200, result
    for profile in original["profiles"]:
        current = request()[1]
        actual = next(p for p in current["profiles"] if p["id"] == profile["id"])
        if actual["enabled"] != profile["enabled"]:
            code, result = request("/profiles/" + profile["id"], "PUT", {"enabled": profile["enabled"],
                "expected_revision": actual["revision"], "expected_enabled": actual["enabled"],
                "expected_monitoring_revision": current["monitoring"]["revision"]})
            assert code == 200, result
    settings = request()[1]["monitoring"]
    if settings["local_enabled"] != original["monitoring"]["local_enabled"]:
        code, result = request("/local/monitoring", "PUT", {"enabled": original["monitoring"]["local_enabled"],
            "expected_revision": settings["revision"]})
        assert code == 200, result
    restored = request()[1]
    require({p["id"]: p["enabled"] for p in restored["profiles"]} == {p["id"]: p["enabled"] for p in original["profiles"]}
        and restored["monitoring"]["default_enabled"] == original["monitoring"]["default_enabled"],
        "isolated fixtures are removed and unrelated original choices are restored")
