"""Bounded GitHub TEST evidence retrieval. Never installs anything."""
import io
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from update_evidence import verify, EvidenceError

# Переходный период переименования репозитория: клиент принципиально не
# следует за HTTP-редиректами, поэтому основное (новое) и запасное (старое)
# имя пробуются явно, пока оба варианта встречаются в опубликованных данных.
REPOSITORIES = ("sv3t0v1k/homecloud",
                "sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud")
APIS = tuple("https://api.github.com/repos/" + repo for repo in REPOSITORIES)
MAX_JSON = 1_000_000
MAX_ZIP = 2_000_000
SHA = re.compile(r"[a-f0-9]{40}\Z")
BLOB_HOST = re.compile(r"productionresultssa[0-9]+\.blob\.core\.windows\.net\Z")


class SourceError(ValueError):
    pass


class NetworkError(SourceError):
    """Транспортная недоступность; не отменяет ранее проверенный кэш."""
    pass


def require(ok, reason):
    if not ok:
        raise SourceError(reason)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def verify_blob_url(location):
    require(type(location) is str, "Missing artifact location")
    try:
        parsed = urllib.parse.urlsplit(location)
        valid = (parsed.scheme == "https"
                 and parsed.hostname is not None
                 and BLOB_HOST.fullmatch(parsed.hostname)
                 and parsed.port in (None, 443)
                 and parsed.username is None
                 and parsed.password is None
                 and not parsed.fragment)
    except ValueError:
        valid = False
    require(valid, "Untrusted artifact redirect")
    return location


class GitHubClient:
    def __init__(self, token):
        require(type(token) is str, "Invalid GitHub credential")
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect())

    def read(self, url, limit, authenticated=False):
        headers = {"Accept": "application/vnd.github+json",
                   "User-Agent": "HomeCloud-Host-Evidence/1"}
        if authenticated and self.token:
            headers["Authorization"] = "Bearer " + self.token
        try:
            request = urllib.request.Request(url, headers=headers)
            with self.opener.open(request, timeout=10) as response:
                if response.status != 200:
                    raise NetworkError("Unexpected HTTP response")
                length = response.headers.get("Content-Length")
                if length is not None:
                    require(length.isdecimal() and int(length) <= limit,
                            "Oversized HTTP response")
                data = response.read(limit + 1)
                require(len(data) <= limit, "Oversized HTTP body")
                return data
        except NetworkError:
            raise
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise NetworkError("Remote evidence unavailable") from error

    def api_json(self, path):
        require(type(path) is str and path.startswith("/")
                and ".." not in path and "//" not in path,
                "Invalid GitHub API path")
        logical = network = None
        for base in APIS:
            try:
                data = self.read(base + path, MAX_JSON, authenticated=True)
                return json.loads(data)
            except NetworkError as error:
                network = error
            except SourceError as error:
                logical = error
            except (ValueError, UnicodeDecodeError) as error:
                raise SourceError("Invalid GitHub JSON") from error
        # Логический отказ важнее сетевой недоступности: при смешанной паре
        # имён он должен привести к invalidate(), а не сохранению кэша.
        if logical is not None:
            raise logical
        if network is not None:
            raise network
        raise SourceError("Remote evidence unavailable")

    def _artifact_location(self, base, artifact_id, headers):
        try:
            self.opener.open(
                urllib.request.Request(
                    base + f"/actions/artifacts/{artifact_id}/zip",
                    headers=headers),
                timeout=10,
            )
        except urllib.error.HTTPError as error:
            code = error.code
            location = error.headers.get("Location")
            error.close()
            if code == 302:
                return verify_blob_url(location)
            raise SourceError("Unexpected artifact response")
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise NetworkError("Remote evidence unavailable") from error
        raise SourceError("Missing artifact redirect")

    def artifact_json(self, artifact_id):
        require(type(artifact_id) is int and artifact_id > 0,
                "Invalid artifact ID")
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "HomeCloud-Host-Evidence/1",
        }
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        logical = network = None
        location = None
        for base in APIS:
            try:
                location = self._artifact_location(base, artifact_id, headers)
                break
            except NetworkError as error:
                network = error
            except SourceError as error:
                logical = error
        if location is None:
            # Логический отказ важнее сетевой недоступности (см. api_json).
            if logical is not None:
                raise logical
            if network is not None:
                raise network
            raise SourceError("Remote evidence unavailable")

        # A completely new request: never forward GitHub Authorization.
        archive = self.read(location, MAX_ZIP, authenticated=False)
        try:
            with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
                entries = bundle.infolist()
                require(len(entries) == 1, "Unexpected ZIP entries")
                member = entries[0]
                require(member.filename == "test-channel.json"
                        and not member.is_dir()
                        and not (member.flag_bits & 1)
                        and member.compress_type in
                        (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                        and member.file_size <= MAX_JSON
                        and member.compress_size <= MAX_ZIP,
                        "Invalid TEST ZIP entry")
                with bundle.open(member) as stream:
                    data = stream.read(MAX_JSON + 1)
                require(len(data) <= MAX_JSON, "Oversized TEST manifest")
                return json.loads(data)
        except (zipfile.BadZipFile, RuntimeError, ValueError,
                UnicodeDecodeError, OSError) as error:
            raise SourceError("Invalid TEST artifact") from error


def complete_inventory(inventory, key):
    require(type(inventory) is dict,
            "Invalid TEST inventory")

    items = inventory.get(key)
    count = inventory.get("total_count")

    require(type(items) is list
            and len(items) < 100
            and type(count) is int
            and count == len(items)
            and all(type(item) is dict for item in items),
            "Incomplete or invalid TEST inventory")

    return items


def positive_id(value):
    return type(value) is int and 0 < value <= 9007199254740991


def select_test_run(client, head):
    """Select the single successful publication for protected TEST HEAD."""
    require(type(head) is str and SHA.fullmatch(head),
            "Invalid TEST HEAD")

    inventory = client.api_json(
        f"/actions/runs?branch=test&head_sha={head}&per_page=100"
    )

    items = complete_inventory(inventory, "workflow_runs")

    selected = [
        item for item in items
        if type(item) is dict
        and item.get("head_sha") == head
        and item.get("head_branch") == "test"
        and item.get("event") in ("push", "workflow_dispatch")
        and item.get("path") == ".github/workflows/ci-v2-fast.yml"
        and item.get("status") == "completed"
        and item.get("conclusion") == "success"
    ]

    require(len(selected) == 1,
            "Ambiguous or missing successful TEST run")

    run = selected[0]
    require(positive_id(run.get("id"))
            and positive_id(run.get("run_attempt")),
            "Invalid TEST run identity")

    return run


def select_test_artifact(client, head, run):
    require(positive_id(run.get("id"))
            and positive_id(run.get("run_attempt")),
            "Invalid TEST run identity")

    inventory = client.api_json(
        f"/actions/runs/{run['id']}/artifacts?per_page=100"
    )

    items = complete_inventory(inventory, "artifacts")
    matches = [
        item for item in items
        if item.get("name") == f"test-channel-{run['run_attempt']}"
    ]

    require(len(matches) == 1,
            "Ambiguous or missing TEST artifact")

    artifact = matches[0]
    origin = artifact.get("workflow_run")

    require(positive_id(artifact.get("id"))
            and artifact.get("expired") is False
            and type(origin) is dict
            and positive_id(origin.get("id"))
            and origin["id"] == run["id"]
            and origin.get("head_sha") == head,
            "Invalid TEST artifact identity")

    return artifact


def fetch_test_evidence(request_hash, shape, client):
    require(type(request_hash) is str
            and re.fullmatch(r"[a-f0-9]{64}", request_hash),
            "Invalid request hash")

    branch = client.api_json("/branches/test")
    require(type(branch) is dict
            and branch.get("protected") is True
            and type(branch.get("commit")) is dict,
            "Invalid protected TEST branch")
    head = branch["commit"].get("sha")
    require(type(head) is str and SHA.fullmatch(head),
            "Invalid TEST HEAD")

    run = select_test_run(client, head)

    artifact = select_test_artifact(client, head, run)
    manifest = client.artifact_json(artifact["id"])

    validated = verify(
        request_hash, branch, run, artifact, manifest, shape
    )

    # Close the window where TEST branch HEAD changed during retrieval.
    current = client.api_json("/branches/test")
    require(type(current) is dict
            and current.get("protected") is True
            and type(current.get("commit")) is dict
            and current["commit"].get("sha") == head,
            "TEST branch moved during verification")

    return validated
