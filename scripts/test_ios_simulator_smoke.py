import importlib.util
import json
import plistlib
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('ios_smoke', Path(__file__).with_name('ios-simulator-smoke.py'))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
DEVICE = '11111111-2222-4333-8444-555555555555'
INVENTORY = {'runtimes': [{'identifier': 'com.apple.CoreSimulator.SimRuntime.iOS-18-0', 'version': '18.0', 'isAvailable': True}], 'devicetypes': [{'identifier': 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', 'minRuntimeVersion': 18 << 16, 'maxRuntimeVersion': 0xffffffff}, {'identifier': 'com.apple.CoreSimulator.SimDeviceType.iPhone-future', 'minRuntimeVersion': 99 << 16}]}


class SmokeTests(unittest.TestCase):
    def fixture(self, root, audience='driver'):
        app = root / 'App.app'
        (app / 'public').mkdir(parents=True)
        config = json.loads((smoke.ROOT / 'config/native-staging.json').read_text())
        expected = json.loads((smoke.ROOT / 'config/native-audiences.json').read_text())[audience]
        (app / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': expected['id'], 'CFBundleDisplayName': expected['name'], 'CFBundleExecutable': 'App', 'CFBundleURLTypes': [{'CFBundleURLSchemes': [expected['scheme']]}]}))
        (app / 'App').write_bytes(b'not-a-real-binary')
        (app / 'capacitor.config.json').write_text(json.dumps({'ios':{'contentInset':'automatic'}}))
        (app / 'public' / 'fixture.js').write_text(json.dumps(config))
        return app

    def runner(self, calls, fail=None):
        def run(stage, args, timeout=45):
            calls.append((stage, args))
            if stage == fail:
                raise smoke.SmokeFailure(stage)
            if stage == 'simulator_inventory':
                return json.dumps(INVENTORY)
            if stage == 'create_simulator':
                return DEVICE
            if stage.endswith('_launch'):
                return 'com.rocoeats.driver: 12345\n'
            if stage.endswith('_process_alive'):
                return '/Devices/' + DEVICE + '/Containers/Bundle/Application/fixture/App.app/App'
            if stage.endswith('_screen_content'):
                return json.dumps({'uiVerified': True, 'expectedEntryDetected': True})
            if stage.endswith('_screenshot'):
                Path(args[-1]).write_bytes(b'\x89PNG\r\n\x1a\n' + bytes(8) + struct.pack('>II', 390, 844))
            return ''
        return run

    def test_both_audiences_install_launch_restart_and_cleanup_only_created_device(self):
        for audience in ('customer', 'driver'):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                calls, pauses = [], []
                report = smoke.run_smoke(self.fixture(root, audience), audience, 'a' * 40, root / 'report', self.runner(calls), pauses.append)
                self.assertTrue(report['completed'])
                self.assertEqual(pauses, [35, 35])
                launches = [args for stage, args in calls if stage.endswith('_launch')]
                self.assertEqual(launches, [['xcrun', 'simctl', 'launch', DEVICE, report['package']]] * 2)
                self.assertFalse(report['authenticatedSessionTested'])
                self.assertFalse(report['physicalDeviceTested'])
                self.assertFalse(report['financialOperationsPerformed'])
                self.assertEqual(calls[-1][1], ['xcrun', 'simctl', 'delete', DEVICE])
                self.assertFalse(any(any(word in args for word in ['openurl', 'privacy', 'push', 'erase', 'all']) for _, args in calls))

    def test_launch_errors_keep_a_safe_classification_without_subprocess_output(self):
        for failure, reason in [
            (subprocess.TimeoutExpired('private command', 45, stderr='private output'), 'command_timeout'),
            (subprocess.CalledProcessError(72, 'private command', stderr='private output'), 'command_exit_72'),
            (subprocess.CalledProcessError(1, 'private command', stderr='(domain=FBSOpenApplicationServiceErrorDomain, code=1) private output'),
             'command_exit_1:FBSOpenApplicationServiceErrorDomain:1'),
            (OSError('private path'), 'command_unavailable'),
        ]:
            with patch.object(smoke.subprocess, 'run', side_effect=failure):
                with self.assertRaises(smoke.SmokeFailure) as caught:
                    smoke.execute('cold_launch', ['fixture'])
            self.assertEqual((caught.exception.stage, caught.exception.reason), ('cold_launch', reason))

    def test_compiled_safe_area_must_not_retain_old_default(self):
        for ios in [{}, {'contentInset':'never'}]:
            with tempfile.TemporaryDirectory() as directory:
                root=Path(directory);app=self.fixture(root);calls=[]
                (app/'capacitor.config.json').write_text(json.dumps({'ios':ios}))
                with self.assertRaisesRegex(smoke.SmokeFailure,'compiled_ios_safe_area'):
                    smoke.run_smoke(app,'driver','a'*40,root/'report',self.runner(calls),lambda _:None)
                self.assertFalse(calls)

    def test_wrong_identity_or_missing_staging_assets_never_creates_device(self):
        for mode in ('wrong_identity', 'missing_assets'):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                app, calls = self.fixture(root), []
                if mode == 'wrong_identity':
                    info = plistlib.loads((app / 'Info.plist').read_bytes()); info['CFBundleIdentifier'] = 'foreign.app'; (app / 'Info.plist').write_bytes(plistlib.dumps(info))
                else:
                    (app / 'public' / 'fixture.js').write_text('unconfigured')
                with self.assertRaises(smoke.SmokeFailure):
                    smoke.run_smoke(app, 'driver', 'a' * 40, root / 'report', self.runner(calls), lambda _: None)
                self.assertEqual(calls, [])

    def test_boot_install_or_process_failure_still_deletes_only_owned_simulator(self):
        for stage in ('boot_ready', 'install', 'cold_process_alive', 'restart_process_alive'):
            with tempfile.TemporaryDirectory() as directory:
                root, calls = Path(directory), []
                with self.assertRaises(smoke.SmokeFailure):
                    smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40, root / 'report', self.runner(calls, stage), lambda _: None)
                report = json.loads((root / 'report/report.json').read_text())
                self.assertFalse(report['completed']); self.assertEqual(report['failureStage'], stage)
                self.assertEqual(calls[-1][1], ['xcrun', 'simctl', 'delete', DEVICE])

    def test_inconclusive_bootstatus_requires_owned_booted_device_and_real_install_checks(self):
        for state in ('Booted', 'Shutdown'):
            with tempfile.TemporaryDirectory() as directory:
                root, calls = Path(directory), []
                original = self.runner(calls, 'boot_ready')
                def run(stage, args, timeout=45):
                    if stage == 'verify_booted_device':
                        return json.dumps({'devices': {'runtime': [{'udid': DEVICE, 'state': state, 'isAvailable': True}]}})
                    return original(stage, args, timeout)
                if state == 'Booted':
                    report = smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40, root / 'report', run, lambda _: None)
                    self.assertTrue(report['completed'])
                    self.assertEqual(report['bootCompletionSignal'], 'booted_state_then_install_and_launch')
                    self.assertTrue(any(stage == 'install' for stage, _ in calls))
                else:
                    with self.assertRaises(smoke.SmokeFailure):
                        smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40, root / 'report', run, lambda _: None)
                    self.assertFalse(any(stage == 'install' for stage, _ in calls))

    def test_live_process_does_not_accept_a_startup_error_screen(self):
        with tempfile.TemporaryDirectory() as directory:
            root, calls = Path(directory), []
            original = self.runner(calls)
            def run(stage, args, timeout=45):
                if stage == 'restart_screen_content':
                    return json.dumps({'uiVerified': False, 'startupErrorDetected': True})
                return original(stage, args, timeout)
            with self.assertRaises(smoke.SmokeFailure):
                smoke.run_smoke(self.fixture(root, 'customer'), 'customer', 'a' * 40, root / 'report', run, lambda _: None)
            report = json.loads((root / 'report/report.json').read_text())
            self.assertFalse(report['completed'])
            self.assertEqual(report['failureStage'], 'restart_screen_content')
            self.assertTrue(report['screens']['restart']['startupErrorDetected'])

    def test_restart_screenshot_timeout_retries_once_and_requires_fresh_evidence(self):
        for outcome in ('captured', 'timed_out', 'app_exited', 'invalid_image', 'wrong_screen'):
            with self.subTest(outcome=outcome), tempfile.TemporaryDirectory() as directory:
                root, calls = Path(directory), []
                original = self.runner(calls)
                valid_png = b'\x89PNG\r\n\x1a\n' + bytes(8) + struct.pack('>II', 390, 844)

                def run(stage, args, timeout=45):
                    if stage == 'restart_screenshot':
                        Path(args[-1]).write_bytes(b'stale capture')
                        raise smoke.SmokeFailure(stage, 'command_timeout')
                    if stage == 'restart_screenshot_retry':
                        calls.append((stage, args))
                        if outcome == 'timed_out':
                            raise smoke.SmokeFailure(stage, 'command_timeout')
                        Path(args[-1]).write_bytes(b'partial' if outcome == 'invalid_image' else valid_png)
                        return ''
                    if stage == 'restart_process_alive_after_capture_retry':
                        return '' if outcome == 'app_exited' else original('restart_process_alive', args, timeout)
                    if stage == 'restart_screen_content' and outcome == 'wrong_screen':
                        return json.dumps({'uiVerified': False})
                    return original(stage, args, timeout)

                output = root / 'report'
                arguments = (self.fixture(root, 'customer'), 'customer', 'a' * 40, output, run, lambda _: None)
                if outcome == 'captured':
                    report = smoke.run_smoke(*arguments)
                    self.assertTrue(report['completed'])
                    self.assertEqual(report['screenshotCompletionSignals'], {'restart': 'retried_capture'})
                    self.assertEqual((output / 'restart.png').read_bytes(), valid_png)
                else:
                    with self.assertRaises(smoke.SmokeFailure):
                        smoke.run_smoke(*arguments)
                    self.assertFalse(json.loads((output / 'report.json').read_text())['completed'])
                retries = [args for stage, args in calls if stage == 'restart_screenshot_retry']
                self.assertEqual(retries, [['xcrun', 'simctl', 'io', DEVICE, 'screenshot', str(output / 'restart-retry.png')]])

    def test_install_timeout_checks_owned_container_before_one_retry(self):
        for installed in (True, False):
            with tempfile.TemporaryDirectory() as directory:
                root, calls = Path(directory), []
                original = self.runner(calls)
                def run(stage, args, timeout=45):
                    if stage == 'install':
                        calls.append((stage, args))
                        raise smoke.SmokeFailure(stage, 'command_timeout')
                    if stage == 'check_install_after_timeout':
                        calls.append((stage, args))
                        if installed:
                            return f'/Devices/{DEVICE}/Containers/App.app'
                        raise smoke.SmokeFailure(stage, 'command_exit_1')
                    return original(stage, args, timeout)
                report = smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40,
                                         root / 'report', run, lambda _: None)
                self.assertIn(('check_install_after_timeout',
                               ['xcrun', 'simctl', 'get_app_container', DEVICE, 'com.rocoeats.driver', 'app']), calls)
                self.assertEqual(sum(stage == 'retry_install_after_timeout' for stage, _ in calls), int(not installed))
                self.assertEqual(report['installCompletionSignal'],
                                 'app_container_after_timeout' if installed else 'retried_install')
            self.assertEqual(calls[-1][1], ['xcrun', 'simctl', 'delete', DEVICE])

    def test_runtime_selection_rejects_unavailable_or_incompatible_without_downloading(self):
        self.assertEqual(smoke.select_device(INVENTORY)[1], 'com.apple.CoreSimulator.SimDeviceType.iPhone-16')
        with self.assertRaises(smoke.SmokeFailure):
            smoke.select_device({'runtimes': [], 'devicetypes': []})
        with self.assertRaises(smoke.SmokeFailure):
            smoke.select_device({**INVENTORY, 'devicetypes': INVENTORY['devicetypes'][1:]})

    def test_launch_timeout_requires_unique_owned_process_before_screen_checks(self):
        for matches in (0, 1, 2):
            with tempfile.TemporaryDirectory() as directory:
                root, calls = Path(directory), []
                original = self.runner(calls)
                def run(stage, args, timeout=45):
                    if stage == 'cold_launch':
                        raise smoke.SmokeFailure(stage, 'command_timeout')
                    if stage == 'cold_check_launch_after_timeout':
                        return ('777 /Devices/another-simulator/App.app/App\n' +
                                ''.join(f'{5000 + i} /Devices/{DEVICE}/App.app/App\n' for i in range(matches)))
                    return original(stage, args, timeout)
                if matches != 1:
                    with self.assertRaisesRegex(smoke.SmokeFailure, 'cold_launch'):
                        smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40,
                                        root / 'report', run, lambda _: None)
                    self.assertFalse(any(stage == 'cold_screen_content' for stage, _ in calls))
                else:
                    report = smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40,
                                             root / 'report', run, lambda _: None)
                    self.assertTrue(report['completed'])
                    self.assertEqual(report['launchCompletionSignals']['cold'], 'owned_process_after_timeout')
                    self.assertIn(('cold_process_alive', ['ps', '-p', '5000', '-o', 'command=']), calls)

    def test_failed_launch_control_separates_simulator_service_from_target_without_passing(self):
        for control_started in (True, False):
            with tempfile.TemporaryDirectory() as directory:
                root, calls = Path(directory), []
                original = self.runner(calls)
                def run(stage, args, timeout=45):
                    if stage == 'cold_launch':
                        raise smoke.SmokeFailure(stage, 'command_timeout')
                    if stage == 'cold_launch_control':
                        calls.append((stage, args))
                        if control_started:
                            return 'com.apple.Preferences: 45678'
                        raise smoke.SmokeFailure(stage, 'command_timeout')
                    return original(stage, args, timeout)
                with self.assertRaisesRegex(smoke.SmokeFailure, 'cold_launch'):
                    smoke.run_smoke(self.fixture(root), 'driver', 'a' * 40, root / 'report', run, lambda _: None)
                report = json.loads((root / 'report/report.json').read_text())
                self.assertFalse(report['completed'])
                self.assertEqual(report['launchControl'], {
                    'bundle': 'com.apple.Preferences',
                    'outcome': 'started' if control_started else 'command_timeout',
                })
                self.assertIn(('cold_launch_control', ['xcrun', 'simctl', 'launch', DEVICE, 'com.apple.Preferences']), calls)
                self.assertEqual(any(stage == 'cold_terminate_control' for stage, _ in calls), control_started)


if __name__ == '__main__':
    unittest.main()
