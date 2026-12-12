#!/usr/bin/env python3
"""Evidence for actual CI filesystems, never image-digest provenance."""
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import re
import subprocess
import sys

BACKEND_HOST_ENVIRONMENTS = ('backend', 'pr-fast-backend')
OS_INVENTORY_ARGV = [
    'dpkg-query', '-W',
    '-f=${Package}\t${Version}\t${Architecture}\t${db:Status-Status}\n',
]


def command(argv):
    result = subprocess.run(argv, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return {'argv': argv, 'exit_code': result.returncode, 'stdout': result.stdout, 'stderr': result.stderr}


def minimization_module():
    spec = importlib.util.spec_from_file_location('minimize_runner', Path(__file__).with_name('minimize-runner.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def validate_minimization(evidence):
    # Every release qualification job uses the actual hosted runner.
    if evidence.get('environment_id'):
        minimization_module().validate(evidence.get('runner_minimization', {}),
                                       evidence['source_commit'], evidence['github'])


def validate_host_platform_identity(evidence):
    github = evidence.get('github', {})
    if github.get('runner_environment') != 'github-hosted':
        raise ValueError('Host platform assurance requires a GitHub-hosted runner')
    if (github.get('runner_os'), github.get('runner_arch')) != ('Linux', 'X64'):
        raise ValueError('Host platform assurance requires Linux/x64')
    if github.get('image_os') != 'ubuntu24':
        raise ValueError('Unsupported or unidentified GitHub runner image')
    image_version = github.get('image_version')
    if not isinstance(image_version, str) or not re.fullmatch(r'\d{8}\.\d+\.\d+', image_version):
        raise ValueError('Missing or invalid GitHub runner image version')
    os_release = evidence.get('os_release', '')
    if not re.search(r'^ID=ubuntu$', os_release, re.MULTILINE) or not re.search(r'^VERSION_ID="?24\.04"?$', os_release, re.MULTILINE):
        raise ValueError('Runner image metadata does not match Ubuntu 24.04 rootfs')



def backend_inventory_sha256(record):
    if not isinstance(record, dict) or record.get('exit_code') != 0:
        raise ValueError('Invalid backend OS baseline inventory')
    text = record.get('stdout')
    if not isinstance(text, str) or not text.strip():
        raise ValueError('Empty backend OS baseline inventory')
    lines = text.splitlines()
    installed = 0
    identities = set()
    for line in lines:
        fields = line.split('\t')
        if len(fields) != 4 or not all(fields):
            raise ValueError('Malformed backend OS baseline inventory')
        name, version, arch, status = fields
        identity = (name, arch)
        if identity in identities:
            raise ValueError('Duplicate backend OS inventory entry')
        identities.add(identity)
        if status == 'installed':
            installed += 1
    if not installed:
        raise ValueError('No installed backend OS packages')
    canonical = '\n'.join(sorted(lines)) + '\n'
    return hashlib.sha256(canonical.encode()).hexdigest()


def validate_backend_baseline(evidence):
    role = evidence.get('environment_id')
    if role not in BACKEND_HOST_ENVIRONMENTS:
        return None

    baseline = evidence.get('backend_os_baseline')

    if not isinstance(baseline, dict):
        raise ValueError('Missing backend OS baseline')

    if (baseline.get('format') != 'homecloud-backend-os-baseline-v1'
            or baseline.get('environment_id') != role
            or baseline.get('source_commit') != evidence.get('source_commit')):
        raise ValueError('Mismatched backend OS baseline identity')

    github = evidence.get('github', {})
    recorded = baseline.get('github', {})

    minimization_module().validate_github_identity(recorded, github)

    if github.get('job') != role:
        raise ValueError('Backend baseline job mismatch')

    for field in ('runner_os', 'runner_arch', 'image_os', 'image_version'):
        if not github.get(field) or recorded.get(field) != github[field]:
            raise ValueError('Backend baseline runner mismatch: ' + field)

    initial = backend_inventory_sha256(baseline.get('inventory'))
    final = backend_inventory_sha256(evidence.get('os_package_inventory'))

    if baseline.get('inventory_sha256') != initial or initial != final:
        raise ValueError('Backend OS baseline changed during workload')

    return initial


def capture_backend_baseline():
    workspace, temporary = minimization_module().context(os.environ)
    role = os.environ.get('GITHUB_JOB')

    if role not in BACKEND_HOST_ENVIRONMENTS:
        raise ValueError('Unexpected backend baseline job')

    source = subprocess.check_output(
        ['git', 'rev-parse', 'HEAD'], cwd=workspace, text=True
    ).strip()

    if not re.fullmatch(r'[a-f0-9]{40}', source):
        raise ValueError('Invalid backend baseline source')

    github = dict(
        run_id=os.environ.get('GITHUB_RUN_ID'),
        run_attempt=os.environ.get('GITHUB_RUN_ATTEMPT'),
        sha=os.environ.get('GITHUB_SHA'),
        job=role,
        runner_environment=os.environ.get('RUNNER_ENVIRONMENT'),
        runner_os=os.environ.get('RUNNER_OS'),
        runner_arch=os.environ.get('RUNNER_ARCH'),
        image_os=os.environ.get('ImageOS'),
        image_version=os.environ.get('ImageVersion'),
    )

    identity = dict(
        github=github,
        os_release=Path('/etc/os-release').read_text(),
    )
    validate_host_platform_identity(identity)

    retained = json.loads(
        (temporary / 'homecloud-runner-minimization.json').read_text()
    )
    minimization_module().validate(retained, source, github)

    inventory = command(OS_INVENTORY_ARGV)
    digest = backend_inventory_sha256(inventory)

    record = dict(
        format='homecloud-backend-os-baseline-v1',
        environment_id=role,
        source_commit=source,
        github=github,
        inventory=inventory,
        inventory_sha256=digest,
    )

    destination = temporary / 'homecloud-backend-os-baseline.json'
    fd = os.open(
        str(destination),
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
    )
    with os.fdopen(fd, 'w') as stream:
        json.dump(record, stream, indent=2)
        stream.write('\n')

    print('PASS: hosted backend OS baseline', digest)


def scopes(workspace, component):
    root = Path(workspace).resolve()
    if root == Path('/') or component not in ('backend', 'frontend', 'none'):
        raise ValueError('Invalid checkout/component scope')
    selected = None if component == 'none' else root / component
    if selected is not None and selected.resolve() != selected:
        raise ValueError('Component directory must not be a symlink')
    return root, selected


def installed_manifests(node_modules, workspace, allow_workspace=False):
    candidate = Path(node_modules)
    if allow_workspace and candidate.is_symlink():
        raise ValueError('Installed component node_modules must not be a symlink')
    root = candidate.resolve()
    checkout = Path(workspace).resolve()
    if not allow_workspace and (root == checkout or checkout in root.parents):
        raise ValueError('Global npm root must be outside checkout')
    if allow_workspace and checkout not in root.parents:
        raise ValueError('Installed component dependencies must remain inside checkout')
    result = []
    def visit(directory):
        for entry in sorted(directory.iterdir()):
            if entry.is_symlink() or not entry.is_dir() or entry.name.startswith('.'):
                continue
            if entry.name.startswith('@'):
                visit(entry)
                continue
            manifest = entry / 'package.json'
            if manifest.is_file() and not manifest.is_symlink():
                package = json.loads(manifest.read_text())
                if not package.get('name') or not package.get('version'):
                    raise ValueError('Installed npm manifest lacks name/version')
                result.append(dict(name=package['name'], version=package['version'], path=str(manifest)))
            nested = entry / 'node_modules'
            if nested.is_dir() and not nested.is_symlink():
                visit(nested)
    visit(root)
    if not result:
        raise ValueError('Missing installed npm manifests')
    return result


def inventory_graph(record):
    if record.get('exit_code') != 0:
        raise ValueError('Installed npm inventory command failed')
    value = json.loads(record['stdout'])
    if not isinstance(value, dict) or value.get('problems') or value.get('error'):
        raise ValueError('Invalid installed npm inventory')
    result = set()
    def walk(node):
        for name, dependency in node.get('dependencies', {}).items():
            # Successful npm ls emits {} for absent optional/peer dependency slots.
            # They are not installed packages; every actual manifest remains mandatory.
            if dependency == {}:
                continue
            if dependency.get('missing') or dependency.get('invalid') or not dependency.get('version'):
                raise ValueError('Incomplete installed npm dependency graph')
            result.add((name, dependency['version']))
            walk(dependency)
    walk(value)
    if not result:
        raise ValueError('Empty installed npm dependency graph')
    return result


def normalize_debian_version(version, epoch=0, release=''):
    value = str(version)
    if release:
        value += '-' + str(release)
    if epoch and ':' not in value:
        value = str(epoch) + ':' + value
    if value.startswith('0:'):
        value = value[2:]
    return value


def validate_os_inventory(report, inventory):
    if inventory.get('exit_code') != 0:
        raise ValueError('Actual OS inventory command failed')
    scanned = set()
    for result in report.get('Results', []):
        if result.get('Class') != 'os-pkgs':
            continue
        for package in result.get('Packages', []):
            scanned.add((package.get('Name'), normalize_debian_version(
                package.get('Version', ''), package.get('Epoch', 0), package.get('Release', '')),
                package.get('Arch')))
    installed = []
    for line in inventory.get('stdout', '').splitlines():
        columns = line.split('\t')
        if len(columns) != 4:
            raise ValueError('Malformed actual OS package inventory')
        name, version, arch, status = columns
        if status != 'installed':
            continue  # dpkg retains removed/config-only records; these are not installed packages.
        if not name or not version or not arch:
            raise ValueError('Incomplete installed OS package inventory')
        installed.append((name.removesuffix(':' + arch), normalize_debian_version(version), arch))
    if not installed:
        raise ValueError('Missing installed OS packages')
    for package in installed:
        if package not in scanned:
            raise ValueError('Installed OS package absent from scan inventory: ' + str(package))


def validate_installed(report, manifests, graph, target):
    expected_graph = inventory_graph(graph)
    actual = {(p['name'], p['version']) for p in manifests}
    # npm graph keys may be installation aliases (string-width-cjs -> string-width).
    # Coverage against Trivy still requires the manifest's canonical Name+Version+path.
    for manifest in manifests:
        directory = Path(manifest['path']).parent
        install_name = directory.name
        if directory.parent.name.startswith('@'):
            install_name = directory.parent.name + '/' + install_name
        actual.add((install_name, manifest['version']))
    if not manifests or not expected_graph.issubset(actual):
        raise ValueError('Installed manifest inventory does not cover npm graph')
    for manifest in manifests:
        expected_path = str(Path(manifest['path'])).lstrip('/')
        relative_path = str(Path(manifest['path']).relative_to(target)).lstrip('/')
        covered = False
        for result in report.get('Results', []):
            if result.get('Class') != 'lang-pkgs' or result.get('Type') != 'node-pkg':
                continue
            for package in result.get('Packages', []):
                if (package.get('Name'), package.get('Version')) != (manifest['name'], manifest['version']):
                    continue
                locations = [package.get('FilePath', ''), package.get('PkgPath', ''), result.get('Target', '')]
                locations.extend(location.get('Path', '') for location in package.get('Locations', []) if isinstance(location, dict))
                if any(str(location).lstrip('/') in (expected_path, relative_path) for location in locations):
                    covered = True
        if not covered:
            raise ValueError('Installed npm package absent from scan inventory: ' + manifest['path'])


def stage_executed_binary(actual, target):
    if not actual.is_file() or not actual.stat().st_mode & 0o111:
        raise ValueError('Executed binary must have executable mode')
    digest = hashlib.sha256(actual.read_bytes()).hexdigest()
    # Preserve the mode actually used to execute this tool, as well as its bytes.
    shutil.copy2(actual, target)
    if not target.stat().st_mode & 0o111 or hashlib.sha256(target.read_bytes()).hexdigest() != digest:
        raise ValueError('Executed binary copy changed bytes or executable mode')
    return digest


def validate_skopeo_tool_contract(environment_id, registrations, closure_path):
    if environment_id not in ('release-images', 'skopeo-qualification'):
        if closure_path:
            raise ValueError('skopeo apt closure is only valid for release or qualification environments')
        return None
    expected_tools = {'docker', 'gh', 'skopeo'} if environment_id == 'release-images' else {'skopeo'}
    if (not isinstance(registrations, list)
            or {item.get('id') for item in registrations if isinstance(item, dict)} != expected_tools
            or len(registrations) != len(expected_tools)):
        raise ValueError('Skopeo environment requires exactly the tools allowed for its mode')
    if not closure_path or not Path(closure_path).is_file():
        raise ValueError('Skopeo environment requires complete apt closure evidence')
    evidence = json.loads(Path(closure_path).read_text())
    expected = dict(format='homecloud-skopeo-apt-closure-v2',
                    source_commit=subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip(),
                    run_id=os.environ.get('GITHUB_RUN_ID'), attempt=os.environ.get('GITHUB_RUN_ATTEMPT'),
                    image_os=os.environ.get('ImageOS'), image_version=os.environ.get('ImageVersion'))
    if any(evidence.get(key) != value or not value for key, value in expected.items()):
        raise ValueError('skopeo closure is not bound to this source/run/runner')
    return hashlib.sha256(Path(closure_path).read_bytes()).hexdigest()


def validate_skopeo_closure_artifacts(evidence, output):
    closure_path = Path(output) / 'skopeo-closure.json'
    summary_path = Path(output) / 'skopeo-closure-summary.json'
    rootfs_path = Path(output) / 'rootfs.json'
    if not closure_path.is_file() or not summary_path.is_file() or not rootfs_path.is_file():
        raise ValueError('Missing strict skopeo dependency closure result')
    closure = json.loads(closure_path.read_text())
    if not isinstance(closure, dict) or closure.get('format') != 'homecloud-skopeo-apt-closure-v2':
        raise ValueError('Missing or unsupported skopeo closure artifact format')
    summary = json.loads(summary_path.read_text())
    closure_hash = hashlib.sha256(closure_path.read_bytes()).hexdigest()
    tools = evidence.get('executed_tools', [])
    environment_id = evidence.get('environment_id')
    expected_tools = {'docker', 'gh', 'skopeo', 'trivy'} if environment_id == 'release-images' else {'skopeo', 'trivy'}
    if (environment_id not in ('release-images', 'skopeo-qualification')
            or {tool.get('id') for tool in tools if isinstance(tool, dict)} != expected_tools
            or len(tools) != len(expected_tools)):
        raise ValueError('Skopeo environment evidence has an incomplete executed tool set')
    skopeo_tool = next((tool for tool in tools if tool.get('id') == 'skopeo'), None)
    if (closure_hash != evidence.get('skopeo_closure_sha256')
            or summary.get('gate') != 'PASS'
            or summary.get('evidence_sha256') != closure_hash
            or summary.get('rootfs_report_sha256') != hashlib.sha256(rootfs_path.read_bytes()).hexdigest()
            or closure.get('source_commit') != evidence.get('source_commit')
            or closure.get('run_id') != evidence.get('github', {}).get('run_id')
            or closure.get('attempt') != evidence.get('github', {}).get('run_attempt')
            or not skopeo_tool
            or closure.get('skopeo', {}).get('sha256') != skopeo_tool.get('sha256')
            or closure.get('skopeo', {}).get('path') != skopeo_tool.get('real_path')):
        raise ValueError('skopeo dependency closure result is incomplete or mismatched')
    return dict(**summary, closure_report_sha256=closure_hash,
                closure_summary_sha256=hashlib.sha256(summary_path.read_bytes()).hexdigest())


PUBLICATION_ENVIRONMENT = 'release-images-static'
PUBLICATION_TOOLS = {'docker', 'gh', 'skopeo', 'trivy'}


def publication_module():
    spec = importlib.util.spec_from_file_location(
        'minimize_publication',
        Path(__file__).with_name('minimize-publication.py'),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def validate_publication_node_inventory(record, report):
    minimization = publication_module()

    expected_npm = {
        Path(path)
        for path in record['provider_npm_manifests']
    }

    provider_roots = {
        path.parent.parent
        for path in expected_npm
    }

    removed_roots = {
        Path(path)
        for path in record['removed_roots']
    }

    observed_npm = set()

    results = report.get('Results')

    if not isinstance(results, list):
        raise ValueError('Missing publication rootfs results')

    for result in results:
        if result.get('Type') != 'node-pkg':
            continue

        packages = result.get('Packages')

        if not isinstance(packages, list):
            raise ValueError('Missing rootfs Node inventory')

        for package in packages:
            name = package.get('Name')
            version = package.get('Version')
            raw = package.get('FilePath')

            if not all(
                isinstance(value, str) and value
                for value in (name, version, raw)
            ):
                raise ValueError(
                    'Incomplete rootfs Node package identity'
                )

            relative = raw.removeprefix('/')

            if any(
                part in ('', '.', '..')
                for part in relative.split('/')
            ):
                raise ValueError(
                    'Invalid rootfs Node package path: ' + raw
                )

            path = Path('/') / relative

            if (
                any(
                    root == path or root in path.parents
                    for root in removed_roots
                )
                or any(
                    minimization.allowed_root(str(parent))
                    for parent in path.parents
                )
                or Path('/usr/lib/node_modules') in path.parents
            ):
                raise ValueError(
                    'Global Node package remains after removal: '
                    + str(path)
                )

            if name == 'npm':
                if path not in expected_npm:
                    raise ValueError(
                        'Unexpected npm outside retained provider runtime: '
                        + str(path)
                    )

                if path in observed_npm:
                    raise ValueError(
                        'Duplicate provider npm inventory: '
                        + str(path)
                    )

                observed_npm.add(path)

            if name in ('corepack', 'npx'):
                allowed = {
                    root / name / 'package.json'
                    for root in provider_roots
                }

                if path not in allowed:
                    raise ValueError(
                        'Unexpected Node package manager: '
                        + str(path)
                    )

    if observed_npm != expected_npm:
        raise ValueError(
            'Provider npm inventory differs from minimization evidence'
        )


def validate_static_publication(evidence, reports):
    if evidence.get('environment_id') != PUBLICATION_ENVIRONMENT:
        raise ValueError('Invalid publication environment')

    if (evidence.get('component') != 'none'
            or evidence.get('component_target') is not None
            or evidence.get('tools') != {}):
        raise ValueError('Unexpected publication component or npm tools')

    if any(key in evidence for key in (
            'global_npm_root', 'global_npm_inventory',
            'global_npm_manifests')):
        raise ValueError('Conflicting global npm evidence')

    record = evidence.get('publication_minimization')

    if not isinstance(record, dict):
        raise ValueError('Missing publication minimization evidence')

    publication_module().validate_record(
        record, evidence['source_commit'], evidence['github']
    )

    if evidence['source_commit'] != evidence['github']['sha']:
        raise ValueError('Publication source mismatch')

    if set(reports) != {'rootfs', 'tools'}:
        raise ValueError('Unexpected publication report set')

    validate_publication_node_inventory(
        record, reports['rootfs']
    )

    tools = evidence.get('executed_tools', [])

    if (len(tools) != 4
            or {tool.get('id') for tool in tools}
            != PUBLICATION_TOOLS):
        raise ValueError('Incomplete publication tool set')

    protected = [
        Path(path) for path in record['removed_roots']
    ] + [
        Path('/opt/runner-cache/externals')
    ]

    for item in evidence['rootfs_excluded_dirs']:
        excluded = Path(item)

        if not excluded.is_absolute():
            raise ValueError('Invalid rootfs exclusion')

        for path in protected:
            if (excluded == path
                    or excluded in path.parents
                    or path in excluded.parents):
                raise ValueError(
                    'Publication rootfs coverage weakened: '
                    + str(excluded)
                )


def verify_publication_ready(output):
    output = Path(output)

    evidence = json.loads(
        (output / 'environment.json').read_text()
    )

    if evidence.get('evidence_status') != 'PASS':
        raise ValueError('Publication environment not qualified')

    record = publication_module().verify_bound()

    if record != evidence.get('publication_minimization'):
        raise ValueError('Publication minimization evidence changed')

    reports = {}

    for name in ('rootfs', 'tools'):
        data = (output / (name + '.json')).read_bytes()

        if hashlib.sha256(data).hexdigest() != evidence[
                'report_sha256'][name]:
            raise ValueError('Publication report changed: ' + name)

        reports[name] = json.loads(data)

    validate_static_publication(evidence, reports)

    spec = importlib.util.spec_from_file_location(
        'scan_policy',
        Path(__file__).with_name('scan-policy.py'),
    )
    policy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(policy)

    if policy.evaluate_environment(
            reports['tools'], component=True)['gate'] != 'PASS':
        raise ValueError('Publication tool security gate blocked')

    for tool in evidence['executed_tools']:
        actual = Path(tool['real_path'])
        staged = Path(tool['scanned_path'])

        digest = hashlib.sha256(actual.read_bytes()).hexdigest()

        if (digest != tool['sha256']
                or digest != tool['postscan_real_sha256']
                or digest != tool['postscan_staged_sha256']
                or digest != hashlib.sha256(
                    staged.read_bytes()).hexdigest()):
            raise ValueError(
                'Publication binary changed: ' + tool['id']
            )

        if tool['id'] != 'trivy':
            selected = shutil.which(tool['id'])

            if not selected or Path(selected).resolve() != actual:
                raise ValueError(
                    'Publication executable changed: ' + tool['id']
                )

    print('PUBLICATION_READY_FOR_REGISTRY_PASS')


def capture(environment_id, component, workspace, output, skip_dirs, scanner, registry=None, closure_path=None):
    root, selected = scopes(workspace, component)
    excluded = skip_dirs.split(',')
    if str(root) not in excluded:
        raise ValueError('Rootfs must exclude the entire checkout before traversal')
    publication = environment_id == PUBLICATION_ENVIRONMENT
    tools = {}
    if publication:
        if component != 'none':
            raise ValueError('Invalid publication component')
        publication_record = publication_module().verify_bound()
    else:
        tools = {name: command([name, '--version']) for name in ('node', 'npm')}
        tools['node']['path'] = command(['node', '-p', 'process.execPath'])
        node_path = Path(tools['node']['path']['stdout'].strip()).resolve()
        tools['node']['sha256'] = hashlib.sha256(node_path.read_bytes()).hexdigest()
        tools['npm']['cli_path'] = str(Path(subprocess.check_output(['which', 'npm'], text=True).strip()).resolve())
        global_root_record = command(['npm', 'root', '--global'])
        if global_root_record['exit_code'] != 0:
            raise ValueError('Cannot identify actual global npm root')
        global_root = str(Path(global_root_record['stdout'].strip()).resolve())
    evidence = dict(format='homecloud-environment-scan-evidence-v1', source_kind='actual-job-filesystem',
                    observed_at=datetime.now(timezone.utc).isoformat(), environment_id=environment_id,
                    platform=f'{platform.system().lower()}/{platform.machine()}', component=component,
                    workspace=str(root), runner_temp=os.environ['RUNNER_TEMP'], source_commit=subprocess.check_output(['git', '-c', 'safe.directory='+str(root), 'rev-parse', 'HEAD'], text=True).strip(), rootfs_target='/', rootfs_excluded_dirs=excluded,
                    component_target=str(selected / 'node_modules') if selected else None, rootfs_artifact_name=Path('/etc/hostname').read_text().strip() or '/', scan_invocations={'rootfs': {'mode': 'rootfs', 'target': '/'}, 'component': {'mode':'rootfs', 'target': str(selected / 'node_modules') if selected else None}, 'tools': {'mode':'rootfs', 'target': str(Path(output, 'executed-tools'))}}, etc_hostname=Path('/etc/hostname').read_text().strip(), tools=tools,
                    os_release=Path('/etc/os-release').read_text(),
                    github=dict(run_id=os.environ.get('GITHUB_RUN_ID'), run_attempt=os.environ.get('GITHUB_RUN_ATTEMPT'),
                                sha=os.environ.get('GITHUB_SHA'), job=os.environ.get('GITHUB_JOB'),
                                runner_environment=os.environ.get('RUNNER_ENVIRONMENT'),
                                runner_os=os.environ.get('RUNNER_OS'), runner_arch=os.environ.get('RUNNER_ARCH'),
                                image_os=os.environ.get('ImageOS'), image_version=os.environ.get('ImageVersion')),
                    execution_policy=dict(observed_cpu_count=os.cpu_count(), trivy_parallel=0, rootfs_timeout_minutes=60, component_timeout_minutes=20, tools_timeout_minutes=15, analyzers_disabled=[]),
                    evidence_status='BLOCKED', scope_limitations=[
                        'Pseudo filesystems and temporary directories excluded; installed system/toolcache directories included.',
                        'Checkout excluded before rootfs traversal; selected application scanned separately.',
                        'Environment is observed at this job step; this is not container image provenance.'])
    evidence['runner_minimization'] = json.loads(Path(os.environ['RUNNER_TEMP'], 'homecloud-runner-minimization.json').read_text())
    if Path(minimization_module().TARGET).exists():
        raise ValueError('Unused SDK reappeared before environment scan')
    validate_minimization(evidence)
    validate_host_platform_identity(evidence)
    if publication:
        evidence['publication_minimization'] = publication_record
    else:
        evidence['global_npm_inventory'] = command(['npm', 'list', '--global', '--all', '--json'])
        evidence['global_npm_root'] = global_root_record
        evidence['global_npm_manifests'] = installed_manifests(global_root, root)
    evidence['os_package_inventory'] = command(OS_INVENTORY_ARGV)
    if environment_id in BACKEND_HOST_ENVIRONMENTS:
        evidence['backend_os_baseline'] = json.loads(
            Path(os.environ['RUNNER_TEMP'], 'homecloud-backend-os-baseline.json').read_text()
        )
    if selected:
        evidence['component_npm_inventory'] = command(['npm', 'list', '--all', '--json', '--prefix', str(selected)])
        evidence['component_npm_manifests'] = installed_manifests(selected / 'node_modules', root, allow_workspace=True)
        evidence['lockfile_sha256'] = hashlib.sha256((selected / 'package-lock.json').read_bytes()).hexdigest()
        if not (selected / 'node_modules').is_dir():
            raise ValueError('Actual installed component dependencies are missing')
    registrations = json.loads(Path(registry).read_text()) if registry else []
    if not isinstance(registrations, list):
        raise ValueError('Executed tool registry must be a list')
    closure_sha256 = validate_skopeo_tool_contract(environment_id, registrations, closure_path)
    if closure_sha256:
        evidence['skopeo_closure_sha256'] = closure_sha256
    registrations.append(dict(id='trivy', path=scanner))
    stage = Path(output, 'executed-tools')
    stage.mkdir()
    evidence['executed_tools_target'] = str(stage)
    evidence['executed_tools'] = []
    used = set()
    for tool in registrations:
        if not isinstance(tool, dict) or not re.fullmatch(r'[a-z0-9][a-z0-9-]*', tool.get('id', '')) or tool['id'] in used:
            raise ValueError('Invalid or duplicate executed tool ID')
        used.add(tool['id'])
        original = Path(tool['path'])
        actual = original.resolve(strict=True)
        if root == actual or root in actual.parents or not actual.is_file():
            raise ValueError('Executed binary must be a regular file outside checkout')
        target = stage / tool['id']
        digest = stage_executed_binary(actual, target)
        version_args = tool.get('version_args', ['--version'])
        if not isinstance(version_args, list) or not all(isinstance(arg, str) for arg in version_args):
            raise ValueError('Invalid tool version arguments')
        evidence['executed_tools'].append(dict(id=tool['id'], requested_path=str(original), real_path=str(actual), sha256=digest, scanned_path=str(target), version=command([str(actual), *version_args])))
    Path(output, 'environment.json').write_text(json.dumps(evidence, indent=2, sort_keys=True) + '\n')


def validate(evidence, reports, metadata, now, java_metadata=None):
    validate_minimization(evidence)
    spec = importlib.util.spec_from_file_location('scan_evidence', Path(__file__).with_name('scan-evidence.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if metadata.get('Version') != 2:
        raise ValueError('Expected vulnerability DB schema 2')
    updated, downloaded, next_update = (module.timestamp(metadata[k]) for k in ('UpdatedAt', 'DownloadedAt', 'NextUpdate'))
    tolerance = timedelta(minutes=5)
    if not (now - timedelta(hours=24) <= updated <= now + tolerance and updated - tolerance <= downloaded <= now + tolerance and next_update > now and next_update > updated):
        raise ValueError('Stale or invalid vulnerability DB metadata')
    if evidence.get('source_kind') != 'actual-job-filesystem' or evidence.get('platform') != 'linux/x86_64':
        raise ValueError('Expected actual Linux amd64 job environment')
    validate_host_platform_identity(evidence)
    if evidence['workspace'] not in evidence['rootfs_excluded_dirs']:
        raise ValueError('Checkout was not excluded')
    if evidence['os_package_inventory']['exit_code'] != 0 or not evidence['os_package_inventory']['stdout'].strip():
        raise ValueError('Missing actual OS package inventory')
    publication = (
        evidence.get('environment_id') == PUBLICATION_ENVIRONMENT
    )
    if publication:
        validate_static_publication(evidence, reports)
    else:
        for name in ('node', 'npm'):
            if evidence['tools'][name]['exit_code'] != 0:
                raise ValueError('Missing actual tool version')
    if not evidence.get('source_commit') or len(evidence['source_commit']) != 40:
        raise ValueError('Missing actual source commit')
    validate_os_inventory(reports['rootfs'], evidence['os_package_inventory'])
    if publication:
        expected = {'rootfs': '/'}
    else:
        validate_installed(reports['rootfs'], evidence['global_npm_manifests'], evidence['global_npm_inventory'], '/')
        global_npm_root = evidence['global_npm_root']['stdout'].strip()
        if not global_npm_root.startswith('/'):
            raise ValueError('Global npm root must be an absolute path')
        validate_installed(reports['global-npm'], evidence['global_npm_manifests'],
                           evidence['global_npm_inventory'], global_npm_root)
        expected = {'rootfs': '/', 'global-npm': global_npm_root}
    if evidence.get('component_target'):
        expected['component'] = evidence['component_target']
        validate_installed(reports['component'], evidence['component_npm_manifests'], evidence['component_npm_inventory'], evidence['component_target'])
    expected['tools'] = evidence['executed_tools_target']
    for tool in evidence['executed_tools']:
        if tool.get('version', {}).get('exit_code') != 0 or not tool.get('version', {}).get('stdout', '').strip():
            raise ValueError('Executed tool version command failed: ' + tool['id'])
        if not any(r.get('Class') == 'lang-pkgs' and r.get('Type') == 'gobinary' and r.get('Packages') and r.get('Target') in (tool['id'], str(Path(evidence['executed_tools_target'], tool['id']))) for r in reports['tools'].get('Results', [])):
            raise ValueError('Missing executed tool binary inventory: ' + tool['id'])
    for name, target in expected.items():
        report = reports[name]
        expected_name = evidence['rootfs_artifact_name'] if name == 'rootfs' else target
        if report.get('ArtifactType') not in ('filesystem', 'rootfs') or report.get('ArtifactName') != expected_name:
            raise ValueError(f'{name}: scan target does not match actual scope')
        if report.get('Trivy', {}).get('Version') != '0.77.0':
            raise ValueError('Unexpected scanner version')
        if any(r.get('Type') == 'jar' for r in report.get('Results', [])):
            if not java_metadata or java_metadata.get('Version') != 1:
                raise ValueError('Java packages require qualified Java DB evidence')
            java_updated, java_downloaded, java_next = (module.timestamp(java_metadata[k]) for k in ('UpdatedAt', 'DownloadedAt', 'NextUpdate'))
            if not (java_updated <= now + tolerance and java_updated - tolerance <= java_downloaded <= now + tolerance and java_next > now and java_next > java_updated):
                raise ValueError('Stale or invalid Java DB metadata')
        package_class = 'os-pkgs' if name == 'rootfs' else 'lang-pkgs'
        if not any(r.get('Class') == package_class and r.get('Packages') for r in report.get('Results', [])):
            raise ValueError(f'{name}: missing actual package inventory')


    validate_backend_baseline(evidence)


def main():
    if sys.argv[1] == 'publication-check':
        verify_publication_ready(sys.argv[2])
        return
    if sys.argv[1] == 'baseline':
        capture_backend_baseline()
        return
    if sys.argv[1] == 'capture':
        try:
            capture(*sys.argv[2:])
        except (ValueError, KeyError, OSError, TypeError, subprocess.SubprocessError) as error:
            Path(sys.argv[5], 'environment.json').write_text(json.dumps(dict(
                format='homecloud-environment-scan-evidence-v1', evidence_status='BLOCKED',
                environment_id=sys.argv[2], error=str(error)), indent=2) + '\n')
            raise
        return
    output, db_path = map(Path, sys.argv[2:])
    path = output / 'environment.json'
    evidence = json.loads(path.read_text())
    try:
        db = json.loads(db_path.read_text())
        evidence['vulnerability_db'] = db
        publication = (
            evidence.get('environment_id') == PUBLICATION_ENVIRONMENT
        )
        names = ('rootfs', 'tools') if publication else (
            'rootfs', 'global-npm', 'tools'
        )
        reports = {
            name: json.loads((output / f'{name}.json').read_text())
            for name in names
        }
        if publication:
            record = publication_module().verify_bound()
            if record != evidence.get('publication_minimization'):
                raise ValueError(
                    'Publication minimization changed during scan'
                )
        if evidence.get('component_target'):
            reports['component'] = json.loads((output / 'component.json').read_text())
        java_path = db_path.parent.parent / 'java-db' / 'metadata.json'
        java_db = json.loads(java_path.read_text()) if java_path.is_file() else None
        evidence['java_db'] = java_db
        retained = json.loads(Path(evidence['runner_temp'], 'homecloud-runner-minimization.json').read_text())
        if retained != evidence['runner_minimization'] or Path(minimization_module().TARGET).exists():
            raise ValueError('Runner minimization changed during environment scan')
        if evidence.get('environment_id') in BACKEND_HOST_ENVIRONMENTS:
            baseline = json.loads(
                Path(evidence['runner_temp'], 'homecloud-backend-os-baseline.json').read_text()
            )
            if baseline != evidence.get('backend_os_baseline'):
                raise ValueError('Backend baseline changed during scan')
            final = command(OS_INVENTORY_ARGV)
            if backend_inventory_sha256(final) != backend_inventory_sha256(evidence['os_package_inventory']):
                raise ValueError('Backend OS inventory changed during scan')
        for tool in evidence['executed_tools']:
            # Recheck both source and staged bytes after every scan, before evidence PASS.
            actual_digest = hashlib.sha256(Path(tool['real_path']).read_bytes()).hexdigest()
            staged_digest = hashlib.sha256(Path(tool['scanned_path']).read_bytes()).hexdigest()
            if actual_digest != tool['sha256'] or staged_digest != tool['sha256']:
                raise ValueError('Executed tool bytes changed during scan: ' + tool['id'])
            tool['postscan_real_sha256'] = actual_digest
            tool['postscan_staged_sha256'] = staged_digest
        validate(evidence, reports, db, datetime.now(timezone.utc), java_db)
        evidence['report_sha256'] = {k: hashlib.sha256((output / f'{k}.json').read_bytes()).hexdigest() for k in reports}
        if evidence.get('environment_id') in ('release-images', 'skopeo-qualification'):
            summary = validate_skopeo_closure_artifacts(evidence, output)
            evidence['skopeo_closure'] = summary
            evidence['report_sha256']['skopeo-closure'] = summary['closure_report_sha256']
            evidence['report_sha256']['skopeo-closure-summary'] = summary['closure_summary_sha256']
        evidence['evidence_status'] = 'PASS'
    except (ValueError, KeyError, OSError, TypeError) as error:
        evidence['error'] = str(error)
        raise
    finally:
        path.write_text(json.dumps(evidence, indent=2, sort_keys=True) + '\n')


if __name__ == '__main__':
    main()
