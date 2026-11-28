import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('encoder_select', ROOT / 'root/scripts/weharbor/encoder-select.py')
sel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sel)

VAINFO_VEGA = """vainfo: Driver version: Mesa Gallium driver 25.0.7 for AMD Radeon Graphics (radeonsi, renoir)
      VAProfileH264ConstrainedBaseline:	VAEntrypointVLD
      VAProfileH264ConstrainedBaseline:	VAEntrypointEncSlice
      VAProfileH264Main               :	VAEntrypointEncSlice
      VAProfileH264High               :	VAEntrypointEncSlice
      VAProfileHEVCMain               :	VAEntrypointVLD
      VAProfileHEVCMain               :	VAEntrypointEncSlice
      VAProfileVP9Profile0            :	VAEntrypointVLD
"""


class EncoderSelectTests(unittest.TestCase):
    def choose(self, env=None, devices=(), hardware=None, va=None):
        def probe(_env):
            if isinstance(hardware, Exception):
                raise hardware
            return hardware or {}
        return sel.choose(env or {}, list(devices), probe, lambda e, d: va or {})

    def test_no_gpu_is_software_h264_with_jpeg_last(self):
        status = self.choose()
        self.assertEqual(status['selected'], 'h264enc')
        self.assertFalse(status['hardware_selected'])
        allowed = status['env_writes']['SELKIES_ENCODER'].split(',')
        self.assertEqual(allowed[0], 'h264enc')
        self.assertEqual(allowed[-1], 'jpeg')

    def test_amd_vaapi_h264_is_hardware(self):
        va = {'node': '/dev/dri/renderD128', 'vendor': 'AMD', 'driver': 'radeonsi', 'va_encode': ['h264', 'h265'],
              'abc_access': True, 'export_driver': 'radeonsi'}
        status = self.choose(devices=['/dev/dri/renderD128'], hardware={'h264': 'vaapi', 'h265': 'vaapi'}, va=va)
        self.assertEqual(status['selected'], 'h264enc')
        self.assertTrue(status['hardware_selected'])
        self.assertEqual(status['env_writes']['LIBVA_DRIVER_NAME'], 'radeonsi')
        self.assertTrue(status['allowed'].startswith('h264enc,h265enc,'))

    def test_vainfo_fallback_when_pixelflux_probe_fails(self):
        va = {'node': '/dev/dri/renderD128', 'va_encode': ['h264'], 'abc_access': True}
        status = self.choose(devices=['/dev/dri/renderD128'], hardware=RuntimeError('boom'), va=va)
        self.assertEqual(status['selected'], 'h264enc')
        self.assertTrue(status['hardware_selected'])
        self.assertIn('probe_error', status)

    def test_gpu_without_h264_prefers_its_codec_then_h264(self):
        status = self.choose(devices=['/dev/nvidiactl'], hardware={'av1': 'nvenc'})
        self.assertEqual(status['allowed'].split(',')[:2], ['av1enc', 'h264enc'])

    def test_unusable_device_warns(self):
        va = {'node': '/dev/dri/renderD128', 'va_encode': ['h264'], 'abc_access': False}
        status = self.choose(devices=['/dev/dri/renderD128'], va=va)
        self.assertFalse(status['hardware_selected'])
        self.assertTrue(any('abc cannot open' in w for w in status['warnings']))

    def test_overrides(self):
        self.assertEqual(self.choose({'SELKIES_ENCODER': 'jpeg'})['env_writes'], {})
        status = self.choose({'WEHARBOR_ENCODER': 'vah264enc'})
        self.assertEqual(status['selected'], 'h264enc')
        soft = self.choose({'WEHARBOR_ENCODER': 'software'}, devices=['/dev/dri/renderD128'], hardware={'h264': 'vaapi'})
        self.assertEqual(soft['env_writes']['SELKIES_USE_CPU'], 'true')
        self.assertFalse(soft['hardware_selected'])
        jpeg = self.choose({'WEHARBOR_ENCODER': 'jpeg'})
        self.assertEqual(jpeg['allowed'].split(',')[0], 'jpeg')
        bogus = self.choose({'WEHARBOR_ENCODER': 'magic'})
        self.assertEqual(bogus['selected'], 'h264enc')
        self.assertTrue(bogus['warnings'])

    def test_parse_vainfo(self):
        self.assertEqual(sel.parse_vainfo(VAINFO_VEGA), ['h264', 'h265'])
        self.assertEqual(sel.parse_vainfo('VAProfileH264Main : VAEntrypointVLD'), [])
        self.assertEqual(sel.parse_vainfo('VAProfileH264Main : VAEntrypointEncSliceLP'), ['h264'])

    def test_va_inspect_driver_by_vendor(self):
        calls = []
        def run(node, driver):
            calls.append(driver)
            return (['h264'], '') if driver in ('radeonsi', 'i965') else ([], 'failed')
        amd = sel.va_inspect({}, ['/dev/dri/renderD128'], vendor=lambda n: '0x1002', run_vainfo=run, can_open=lambda n: True)
        self.assertEqual((amd['vendor'], amd['export_driver'], amd['va_encode']), ('AMD', 'radeonsi', ['h264']))
        old_intel = sel.va_inspect({}, ['/dev/dri/renderD128'], vendor=lambda n: '0x8086', run_vainfo=run, can_open=lambda n: True)
        self.assertEqual(old_intel['export_driver'], 'i965')
        preset = sel.va_inspect({'LIBVA_DRIVER_NAME': 'iHD'}, ['/dev/dri/renderD128'], vendor=lambda n: '0x8086',
                                run_vainfo=lambda n, d: (['h264'], ''), can_open=lambda n: True)
        self.assertNotIn('export_driver', preset)
        nvidia = sel.va_inspect({}, ['/dev/dri/renderD128'], vendor=lambda n: '0x10de', run_vainfo=run, can_open=lambda n: True)
        self.assertEqual(nvidia['va_encode'], [])
        self.assertEqual(sel.va_inspect({}, ['/dev/nvidiactl']), {})

    def test_main_exports_environment_and_status(self):
        with tempfile.TemporaryDirectory() as temp, mock.patch.dict(os.environ, {'WEHARBOR_ENCODER': 'auto'}, clear=False):
            env_dir, status_file = Path(temp, 'env'), Path(temp, 'run/encoder.json')
            env_dir.mkdir()
            with mock.patch.object(sel, 'ENV_DIR', env_dir), mock.patch.object(sel, 'STATUS', status_file), \
                    mock.patch.object(sel, 'gpu_devices', return_value=[]):
                os.environ.pop('SELKIES_ENCODER', None)
                self.assertEqual(sel.main(), 0)
            self.assertTrue((env_dir / 'SELKIES_ENCODER').read_text().endswith(',jpeg'))
            self.assertEqual(json.loads(status_file.read_text())['selected'], 'h264enc')

    def test_service_runs_before_selkies(self):
        base = ROOT / 'root/etc/s6-overlay/s6-rc.d'
        self.assertTrue((base / 'svc-selkies/dependencies.d/init-weharbor-encoder').exists())
        self.assertTrue((base / 'init-weharbor-encoder/dependencies.d/init-video').exists())
        self.assertTrue((base / 'user/contents.d/init-weharbor-encoder').exists())
        self.assertIn('init-weharbor-encoder/run', (ROOT / 'Dockerfile').read_text())


if __name__ == '__main__':
    unittest.main()
