#!/usr/bin/env python3
"""Reject a PR candidate whose HEAD or base changed during CI."""
import argparse
import json
from pathlib import Path
import re
import sys

SHA = re.compile(r'[a-f0-9]{40}\Z')


def validate(event, live, checkout):
    original = event['pull_request']
    event_head, event_base = original['head']['sha'], original['base']['sha']
    live_head, live_base = live['head']['sha'], live['base']['sha']
    if not all(isinstance(value, str) and SHA.fullmatch(value)
               for value in (event_head, event_base, live_head, live_base, checkout)):
        raise ValueError('Invalid candidate SHA')
    if checkout != event_head or (live_head, live_base) != (event_head, event_base):
        raise ValueError('PR HEAD or base changed after CI started')
    return {'head_sha': event_head, 'base_sha': event_base}


def validate_push(event, live, checkout, branch):
    if branch != 'test' or event.get('ref') != 'refs/heads/test':
        raise ValueError('unexpected push branch')
    original = event.get('after')
    current = live.get('commit', {}).get('sha')
    if not all(isinstance(value, str) and SHA.fullmatch(value)
               for value in (original, current, checkout)):
        raise ValueError('Invalid test candidate SHA')
    if original != current or checkout != original:
        raise ValueError('test branch HEAD changed after CI started')
    return {'head_sha': original, 'branch': branch}


def validate_dispatch(event, live, checkout, branch, dispatch_sha):
    if (branch != 'test'
            or event.get('ref') not in ('test', 'refs/heads/test')):
        raise ValueError('unexpected dispatch branch')

    if live.get('protected') is not True:
        raise ValueError('TEST branch is not protected')

    inputs = event.get('inputs')
    if type(inputs) is not dict:
        raise ValueError('missing dispatch inputs')

    requested = inputs.get('commit')
    current = live.get('commit', {}).get('sha')

    if not all(
        type(value) is str and SHA.fullmatch(value)
        for value in (requested, current, checkout, dispatch_sha)
    ):
        raise ValueError('invalid manual TEST candidate SHA')

    if not requested == current == checkout == dispatch_sha:
        raise ValueError('manual TEST candidate SHA mismatch')

    return {'head_sha': requested, 'branch': branch}


def validate_publication_inventory(inventory, head, run_id, attempt=None):
    if (type(head) is not str or not SHA.fullmatch(head)
            or type(run_id) is not str
            or not re.fullmatch(r'[1-9][0-9]*', run_id)):
        raise ValueError('invalid publication identity')

    if type(inventory) is not dict:
        raise ValueError('invalid TEST publication inventory')

    items = inventory.get('workflow_runs')

    if (type(items) is not list
            or len(items) >= 100
            or type(inventory.get('total_count')) is not int
            or inventory['total_count'] != len(items)
            or any(type(item) is not dict for item in items)):
        raise ValueError('incomplete TEST publication inventory')

    current = []

    for item in items:
        if (item.get('head_sha') != head
                or item.get('head_branch') != 'test'
                or item.get('path') != '.github/workflows/ci-v2-fast.yml'
                or item.get('event') not in ('push', 'workflow_dispatch')):
            continue

        identity = item.get('id')

        if type(identity) is not int or identity <= 0:
            raise ValueError('invalid publication run ID')

        if str(identity) == run_id:
            current.append(item)
            continue

        if (item.get('status') == 'completed'
                and item.get('conclusion') == 'success'):
            raise ValueError(
                'TEST SHA already published by another successful run'
            )

    if len(current) != 1 or current[0].get('event') != 'workflow_dispatch':
        raise ValueError('current manual TEST run unavailable')

    if attempt is not None:
        if (type(attempt) is not str
                or not re.fullmatch(r'[1-9][0-9]*', attempt)
                or type(current[0].get('run_attempt')) is not int
                or str(current[0]['run_attempt']) != attempt):
            raise ValueError('current publication attempt mismatch')

    return {'head_sha': head, 'run_id': run_id}


def validate_terminal_artifact(inventory, head, run_id,
                               attempt, artifact_id):
    if (type(head) is not str or not SHA.fullmatch(head)
            or not all(
                type(value) is str
                and re.fullmatch(r'[1-9][0-9]*', value)
                for value in (run_id, attempt, artifact_id)
            )):
        raise ValueError('invalid terminal artifact identity')

    if type(inventory) is not dict:
        raise ValueError('invalid terminal artifact inventory')

    items = inventory.get('artifacts')

    if (type(items) is not list
            or len(items) >= 100
            or type(inventory.get('total_count')) is not int
            or inventory['total_count'] != len(items)
            or any(type(item) is not dict for item in items)):
        raise ValueError('incomplete terminal artifact inventory')

    matches = [
        item for item in items
        if item.get('name') == f'test-channel-{attempt}'
    ]

    if len(matches) != 1:
        raise ValueError('missing or ambiguous terminal artifact')

    item = matches[0]
    owner = item.get('workflow_run')

    if (type(item.get('id')) is not int
            or str(item['id']) != artifact_id
            or item.get('expired') is not False
            or type(owner) is not dict
            or type(owner.get('id')) is not int
            or str(owner['id']) != run_id
            or owner.get('head_sha') != head):
        raise ValueError('terminal artifact binding mismatch')

    return item


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--event', required=True)
    parser.add_argument('--live', required=True)
    parser.add_argument('--checkout', required=True)
    parser.add_argument('--branch')
    parser.add_argument('--dispatch-sha')
    parser.add_argument('--runs')
    parser.add_argument('--run-id')
    args = parser.parse_args()
    try:
        event = json.loads(Path(args.event).read_text())
        live = json.loads(Path(args.live).read_text())
        if args.dispatch_sha is not None:
            result = validate_dispatch(
                event, live, args.checkout,
                args.branch, args.dispatch_sha
            )
            if not args.runs or not args.run_id:
                raise ValueError('missing publication inventory')
            inventory = json.loads(Path(args.runs).read_text())
            validate_publication_inventory(
                inventory, args.dispatch_sha, args.run_id
            )
        else:
            if args.runs is not None or args.run_id is not None:
                raise ValueError('unexpected publication inventory')
            result = (
                validate_push(event, live, args.checkout, args.branch)
                if args.branch else validate(event, live, args.checkout)
            )
        print(json.dumps(result, sort_keys=True))
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f'BLOCKED: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
