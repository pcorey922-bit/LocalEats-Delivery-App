"""Optional signed-out process smoke on an ephemeral CI simulator; no UI actions."""
import hashlib
import json
import os
import plistlib
import re
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class SmokeFailure(Exception):
    def __init__(self, stage, reason=None):
        self.stage = stage
        self.reason = reason
        super().__init__(stage)


def version_score(version):
    parts = [int(p) for p in str(version).split('.')]
    parts = (parts + [0, 0])[:3]
    return (parts[0] << 16) + (parts[1] << 8) + parts[2]


def select_device(inventory):
    runtimes = sorted((r for r in inventory['runtimes'] if r.get('isAvailable') is True and r['identifier'].startswith('com.apple.CoreSimulator.SimRuntime.iOS-')), key=lambda r: version_score(r['version']), reverse=True)
    for runtime in runtimes:
        score = version_score(runtime['version'])
        types = [d for d in inventory['devicetypes'] if d['identifier'].startswith('com.apple.CoreSimulator.SimDeviceType.iPhone-') and d.get('minRuntimeVersion', 0) <= score <= d.get('maxRuntimeVersion', 0xffffffff)]
        if types:
            selected = max(types, key=lambda d: (d.get('minRuntimeVersion', 0), d['identifier']))
            return runtime['identifier'], selected['identifier']
    raise SmokeFailure('available_ios_runtime')


def execute(stage, args, timeout=45):
    try:
        return subprocess.run(args, check=True, capture_output=True, text=True, timeout=timeout).stdout
    except subprocess.TimeoutExpired:
        raise SmokeFailure(stage, 'command_timeout') from None
    except subprocess.CalledProcessError as error:
        reason = 'command_exit_' + str(error.returncode)
        domain = re.search(
            r'domain=(FBSOpenApplicationServiceErrorDomain|NSPOSIXErrorDomain|LSApplicationWorkspaceErrorDomain|'
            r'com\.apple\.CoreSimulator\.SimError|NSMachErrorDomain),\s*code=(-?\d+)',
            error.stderr or '',
        )
        if domain:
            reason += ':' + domain[1] + ':' + domain[2]
        raise SmokeFailure(stage, reason) from None
    except OSError:
        raise SmokeFailure(stage, 'command_unavailable') from None


def run_smoke(app, audience, source, output, run=execute, pause=time.sleep):
    output.mkdir(parents=True, exist_ok=True)
    report = {'audience': audience, 'source': source, 'completed': False, 'checks': [], 'authenticatedSessionTested': False, 'physicalDeviceTested': False, 'uiInputActionsPerformed': False, 'permissionActionsPerformed': False, 'providerDeliveryTested': False, 'financialOperationsPerformed': False}
    device = None
    failure = None
    try:
        if audience not in ('customer', 'driver') or not re.fullmatch('[a-f0-9]{40}', source):
            raise SmokeFailure('source_identity')
        expected = json.loads((ROOT / 'config/native-audiences.json').read_text())[audience]
        config = json.loads((ROOT / 'config/native-staging.json').read_text())
        info = plistlib.loads((app / 'Info.plist').read_bytes())
        schemes = [scheme for item in info.get('CFBundleURLTypes', []) for scheme in item.get('CFBundleURLSchemes', [])]
        executable = info.get('CFBundleExecutable', '')
        if info.get('CFBundleIdentifier') != expected['id'] or info.get('CFBundleDisplayName') != expected['name'] or schemes != [expected['scheme']] or not re.fullmatch('[A-Za-z0-9_.-]+', executable):
            raise SmokeFailure('compiled_identity')
        if app.is_symlink() or not app.name.endswith('.app') or not (app / executable).is_file():
            raise SmokeFailure('compiled_bundle')
        assets = list((app / 'public').rglob('*.js'))
        contents = [p.read_bytes() for p in assets if not p.is_symlink()]
        if not contents or not all(any(value.encode() in data for data in contents) for value in config.values()):
            raise SmokeFailure('public_staging_configuration')
        native_config = json.loads((app / 'capacitor.config.json').read_text())
        if native_config.get('ios', {}).get('contentInset') != 'automatic':
            raise SmokeFailure('compiled_ios_safe_area')
        report['checks'].append('compiled_ios_safe_area')
        report.update({'package': expected['id'], 'name': expected['name'], 'scheme': expected['scheme'], 'apiOrigin': config['apiOrigin'], 'executableSha256': hashlib.sha256((app / executable).read_bytes()).hexdigest()})
        report['checks'].append('compiled_identity_and_public_staging_configuration')
        runtime, device_type = select_device(json.loads(run('simulator_inventory', ['xcrun', 'simctl', 'list', '--json'])))
        created = run('create_simulator', ['xcrun', 'simctl', 'create', 'RoCoEats-QA-' + audience, device_type, runtime]).strip()
        try:
            device = str(uuid.UUID(created)).upper()
        except ValueError:
            raise SmokeFailure('created_device_identity') from None
        report['runtime'] = runtime
        run('boot', ['xcrun', 'simctl', 'boot', device])
        try:
            run('boot_ready', ['xcrun', 'simctl', 'bootstatus', device, '-b'], timeout=180)
            report['bootCompletionSignal'] = 'bootstatus'
        except SmokeFailure:
            # An inconclusive bootstatus wait is not proof of readiness.
            # Require this OWN device to report Booted, then the real bounded
            # install/launch checks. Never extend the wait or infer UI acceptance.
            try:
                inventory = json.loads(run('verify_booted_device', ['xcrun', 'simctl', 'list', 'devices', '--json']))
                booted = any(d.get('udid', '').upper() == device and d.get('state') == 'Booted' and d.get('isAvailable') is True for items in inventory['devices'].values() for d in items)
            except (SmokeFailure, ValueError, KeyError, TypeError):
                booted = False
            if not booted:
                raise SmokeFailure('boot_ready')
            report['bootCompletionSignal'] = 'booted_state_then_install_and_launch'

        install = ['xcrun', 'simctl', 'install', device, str(app.resolve())]
        try:
            run('install', install, timeout=60)
            report['installCompletionSignal'] = 'install'
        except SmokeFailure as error:
            if error.reason != 'command_timeout':
                raise
            # The simulator may commit an install after the CLI times out.
            # Check only the app installed on this run's own device.
            try:
                container = run('check_install_after_timeout',
                                ['xcrun', 'simctl', 'get_app_container', device, expected['id'], 'app'],
                                timeout=20).strip()
            except SmokeFailure:
                container = ''
            if Path(container).name == app.name and Path(container).is_absolute():
                report['installCompletionSignal'] = 'app_container_after_timeout'
            else:
                run('retry_install_after_timeout', install, timeout=90)
                report['installCompletionSignal'] = 'retried_install'
        report['checks'].append('installed')
        for phase in ('cold', 'restart'):
            # A newly installed app is stopped and the previous phase explicitly
            # terminates it. Avoid asking Simulator to kill a nonexistent process.
            # The first launch after an inconclusive bootstatus can need more
            # time for simulator services to become responsive.
            process_path = '/' + app.name + '/' + executable
            try:
                launched = run(phase + '_launch', ['xcrun', 'simctl', 'launch', device, expected['id']],
                               timeout=90 if phase == 'cold' else 45)
                match = re.search(r':\s*([1-9][0-9]*)\s*$', launched)
                if not match:
                    raise SmokeFailure(phase + '_process_identity')
                pid = match[1]
            except SmokeFailure as error:
                if error.reason != 'command_timeout':
                    raise
                # A response timeout can occur after the app has launched.
                # Only a unique process belonging to this exact simulator counts.
                processes = run(phase + '_check_launch_after_timeout', ['ps', '-Ao', 'pid=,command='], timeout=15)
                candidates = []
                for line in processes.splitlines():
                    match = re.fullmatch(r'\s*([1-9][0-9]*)\s+(.*)', line)
                    if match and device.lower() in match[2].lower() and match[2].endswith(process_path):
                        candidates.append(match[1])
                if len(candidates) != 1:
                    if not candidates:
                        # Separate a failed launch service from a failure specific
                        # to the target app. Settings is installed by the runtime.
                        control_id = 'com.apple.Preferences'
                        control = {'bundle': control_id}
                        report['launchControl'] = control
                        try:
                            response = run(phase + '_launch_control',
                                           ['xcrun', 'simctl', 'launch', device, control_id], timeout=25)
                            if re.fullmatch(r'com\.apple\.Preferences:\s*[1-9][0-9]*\s*', response.strip()):
                                control['outcome'] = 'started'
                                run(phase + '_terminate_control',
                                    ['xcrun', 'simctl', 'terminate', device, control_id], timeout=15)
                            else:
                                control['outcome'] = 'unconfirmed'
                        except SmokeFailure as control_error:
                            control.setdefault('outcome', control_error.reason or 'unconfirmed')
                    raise error
                pid = candidates[0]
                report.setdefault('launchCompletionSignals', {})[phase] = 'owned_process_after_timeout'
            pause(35)
            command = run(phase + '_process_alive', ['ps', '-p', pid, '-o', 'command='])
            if device.lower() not in command.lower() or process_path not in command:
                raise SmokeFailure(phase + '_process_identity')
            screenshot = output / (phase + '.png')
            capture = ['xcrun', 'simctl', 'io', device, 'screenshot']
            first_capture = output / (phase + '-attempt.png')
            captured = first_capture
            try:
                run(phase + '_screenshot', capture + [str(first_capture)])
            except SmokeFailure as error:
                if error.reason != 'command_timeout':
                    raise
                # Capture to a fresh path. A stalled command may still write a
                # partial image, and a successful retry must supply its own.
                captured = output / (phase + '-retry.png')
                run(phase + '_screenshot_retry', capture + [str(captured)], timeout=60)
                command = run(phase + '_process_alive_after_capture_retry', ['ps', '-p', pid, '-o', 'command='])
                if device.lower() not in command.lower() or process_path not in command:
                    raise SmokeFailure(phase + '_process_identity')
            data = captured.read_bytes()
            if data[:8] != b'\x89PNG\r\n\x1a\n' or len(data) < 24 or min(struct.unpack('>II', data[16:24])) == 0:
                raise SmokeFailure(phase + '_screenshot')
            captured.replace(screenshot)
            if captured != first_capture:
                first_capture.unlink(missing_ok=True)
                report.setdefault('screenshotCompletionSignals', {})[phase] = 'retried_capture'
            report['checks'].append(phase + '_launch_process_survived_35_seconds_and_screenshot')
            checker = [os.environ['ROCOEATS_IOS_IMAGE_CHECKER']] if os.environ.get('ROCOEATS_IOS_IMAGE_CHECKER') else ['swift', str(ROOT / 'scripts/verify-ios-smoke-image.swift')]
            evidence = json.loads(run(phase + '_screen_content', checker + [str(screenshot), audience], timeout=60))
            if not isinstance(evidence, dict):
                raise SmokeFailure(phase + '_screen_content')
            report.setdefault('screens', {})[phase] = {key: evidence.get(key) is True for key in ['uiVerified','startupErrorDetected','expectedEntryDetected','unexpectedCustomerPaths','ocrUnavailable']}
            if evidence.get('uiVerified') is not True:
                raise SmokeFailure(phase + '_screen_content')
            report['checks'].append(phase + '_signed_out_screen_content')
            run(phase + '_terminate', ['xcrun', 'simctl', 'terminate', device, expected['id']])
    except SmokeFailure as error:
        failure = error
    except (OSError, ValueError, KeyError, TypeError):
        failure = SmokeFailure('invalid_bundle_or_runtime_evidence')
    finally:
        if device:
            # Delete ONLY the device created by this call. Never erase/delete all.
            for stage, verb in [('shutdown_created_simulator', 'shutdown'), ('delete_created_simulator', 'delete')]:
                try:
                    run(stage, ['xcrun', 'simctl', verb, device], timeout=60)
                except SmokeFailure:
                    failure = failure or SmokeFailure(stage)
        report['completed'] = failure is None
        if failure:
            report['failureStage'] = failure.stage
            if failure.reason:
                report['failureReason'] = failure.reason
        report['limits'] = 'Process survival and offline signed-out screenshot recognition only; no authentication, GPS, push, delivery lifecycle, signing or physical acceptance inferred.'
        (output / 'report.json').write_text(json.dumps(report, indent=2) + '\n')
    if failure:
        raise failure
    return report


if __name__ == '__main__':
    try:
        if len(sys.argv) != 4:
            raise SmokeFailure('arguments')
        result = run_smoke(Path(sys.argv[1]), sys.argv[2], os.environ.get('GITHUB_SHA', ''), Path(sys.argv[3]))
        print('PASS iOS simulator installation/cold-launch/restart process checks; review screenshots. No physical/auth/provider acceptance claim.')
    except SmokeFailure as error:
        print('iOS simulator smoke failed at ' + error.stage + '; inspect sanitized report.', file=sys.stderr)
        sys.exit(1)
