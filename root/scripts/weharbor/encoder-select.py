#!/usr/bin/env python3
"""Choose Selkies' default video encoder at container start.

Selkies 2.0 takes ``SELKIES_ENCODER`` as a list: the first item is the encoder a
new browser starts on, the whole list is what a browser may switch to. WeHarbor
fills it in before ``svc-selkies`` starts:

* ``WEHARBOR_ENCODER=auto`` (default): ask pixelflux which codecs the GPU the
  container was given encodes (NVENC or VA-API). H.264 on that GPU wins (every
  browser decodes it, with the lowest latency); a GPU without H.264 puts its best
  codec first; no GPU means software H.264 (x264).
* ``WEHARBOR_ENCODER=<codec>`` pins the default (``h264``/``x264enc``, ``h265``,
  ``av1``, ``vp9``, ``vp8``, ``striped``, ``jpeg``); ``software`` is H.264 with
  GPU encoding switched off.
* An explicit ``SELKIES_ENCODER`` always wins and is left untouched.

In every list JPEG comes last, so a browser only lands on it when it cannot
decode any video codec. The outcome goes to the log and to
``/run/weharbor/encoder.json``. Any failure leaves Selkies' own default.
"""
import glob
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ENV_DIR = Path(os.environ.get('WEHARBOR_S6_ENV_DIR', '/run/s6/container_environment'))
STATUS = Path(os.environ.get('WEHARBOR_ENCODER_STATUS', '/run/weharbor/encoder.json'))
PIXELFLUX_PYTHON = os.environ.get('WEHARBOR_PIXELFLUX_PYTHON', '/lsiopy/bin/python')

CODEC_ENCODER = {'h264': 'h264enc', 'h265': 'h265enc', 'av1': 'av1enc', 'vp9': 'vp9enc', 'vp8': 'vp8enc'}
# Order a GPU's codecs are preferred in: H.264 first for browser support and decode latency.
HARDWARE_ORDER = ('h264', 'h265', 'av1', 'vp9', 'vp8')
# Every encoder Selkies 2.0 serves, video first and JPEG last of all.
STANDARD_ORDER = ('h264enc', 'h265enc', 'av1enc', 'vp9enc', 'vp8enc', 'h264enc-striped', 'jpeg')
ALIASES = {
    'h264': 'h264enc', 'avc': 'h264enc', 'x264': 'h264enc', 'x264enc': 'h264enc', 'openh264enc': 'h264enc',
    'nvh264enc': 'h264enc', 'vah264enc': 'h264enc', 'h264enc': 'h264enc', 'software': 'h264enc',
    'h265': 'h265enc', 'hevc': 'h265enc', 'h265enc': 'h265enc',
    'av1': 'av1enc', 'av1enc': 'av1enc', 'vp9': 'vp9enc', 'vp9enc': 'vp9enc', 'vp8': 'vp8enc', 'vp8enc': 'vp8enc',
    'striped': 'h264enc-striped', 'x264enc-striped': 'h264enc-striped', 'h264enc-striped': 'h264enc-striped',
    'jpeg': 'jpeg', 'jpg': 'jpeg',
}


def gpu_devices():
    """Render nodes and the NVIDIA control device this container was given."""
    devices = sorted(glob.glob('/dev/dri/renderD*'))
    if os.path.exists('/dev/nvidiactl'):
        devices.append('/dev/nvidiactl')
    return devices


# PCI vendor -> VA-API driver mesa/intel ship in the image (radeonsi_drv_video.so, iHD_drv_video.so).
VENDOR_DRIVERS = {'0x1002': 'radeonsi', '0x1022': 'radeonsi', '0x8086': 'iHD'}
VENDOR_NAMES = {'0x1002': 'AMD', '0x1022': 'AMD', '0x8086': 'Intel', '0x10de': 'NVIDIA'}


def render_node(env, devices):
    """The render node the encoder opens: DRI_NODE, else the first one."""
    node = (env.get('DRI_NODE') or '').strip()
    if node:
        return node
    return next((d for d in devices if '/renderD' in d), '')


def node_vendor(node):
    """PCI vendor id ('0x1002') of a render node, '' when unknown."""
    try:
        return Path('/sys/class/drm', Path(node).name, 'device/vendor').read_text().strip().lower()
    except OSError:
        return ''


def parse_vainfo(text):
    """Codecs whose profiles vainfo lists with an encode entrypoint (EncSlice / EncSliceLP)."""
    codecs = set()
    for line in text.splitlines():
        match = re.search(r'VAProfile(\w+)\s*:\s*VAEntrypointEncSlice', line)
        if not match:
            continue
        profile = match[1].lower()
        for prefix, codec in (('h264', 'h264'), ('hevc', 'h265'), ('av1', 'av1'), ('vp9', 'vp9'), ('vp8', 'vp8')):
            if profile.startswith(prefix):
                codecs.add(codec)
    return sorted(codecs)


def vainfo(node, driver, timeout=15):
    """Run vainfo on a render node; returns (encode codecs, error)."""
    env = dict(os.environ)
    if driver:
        env['LIBVA_DRIVER_NAME'] = driver
    try:
        result = subprocess.run(['vainfo', '--display', 'drm', '--device', node], capture_output=True,
                                text=True, timeout=timeout, env=env, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return [], str(error)
    if result.returncode != 0:
        lines = (result.stderr or result.stdout or 'vainfo failed').strip().splitlines()
        return [], lines[-1] if lines else 'vainfo failed'
    return parse_vainfo(result.stdout), ''


def abc_can_open(node):
    """Whether user abc (who runs Selkies) may read and write the render node."""
    try:
        result = subprocess.run(['s6-setuidgid', 'abc', 'sh', '-c', 'test -r "$0" && test -w "$0"', node],
                                capture_output=True, timeout=10, check=False)
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return None


def va_inspect(env, devices, vendor=node_vendor, run_vainfo=vainfo, can_open=abc_can_open):
    """VA-API facts for the render node: vendor, driver to export, encode codecs, abc access."""
    node = render_node(env, devices)
    if not node:
        return {}
    pci = vendor(node)
    info = {'node': node, 'vendor': VENDOR_NAMES.get(pci, pci or 'unknown')}
    preset = (env.get('LIBVA_DRIVER_NAME') or '').strip()
    driver = preset or VENDOR_DRIVERS.get(pci, '')
    if pci == '0x10de':
        driver = preset  # NVIDIA encodes through NVENC, not VA-API
    codecs, error = run_vainfo(node, driver) if pci != '0x10de' else ([], '')
    if pci == '0x8086' and not preset and not codecs:
        # Gen 10 and older Intel GPUs need the legacy i965 driver.
        legacy, legacy_error = run_vainfo(node, 'i965')
        if legacy:
            driver, codecs, error = 'i965', legacy, ''
    info.update(driver=driver or None, va_encode=codecs, abc_access=can_open(node))
    if error:
        info['va_error'] = str(error)[:200]
    if driver and not preset and codecs:
        info['export_driver'] = driver
    return info


def encode_node_index(env):
    """The render-node index Selkies' encoder opens: DRI_NODE when set, else auto (-2)."""
    match = re.search(r'renderD(\d+)$', env.get('DRI_NODE', '') or '')
    return int(match[1]) - 128 if match else -2


def probe_hardware(env, timeout=30):
    """Codec -> backend ('nvenc', 'vaapi', ...) that pixelflux encodes on the GPU, {} if none."""
    code = ('import json,sys,pixelflux;'
            'print(json.dumps(dict(pixelflux.hardware_encoders(int(sys.argv[1]), sys.argv[2]))))')
    python = PIXELFLUX_PYTHON if os.access(PIXELFLUX_PYTHON, os.X_OK) else sys.executable
    result = subprocess.run([python, '-c', code, str(encode_node_index(env)), env.get('AUTO_GPU', 'true') or 'true'],
                            capture_output=True, text=True, timeout=timeout, check=False,
                            env={**os.environ, **{k: v for k, v in env.items() if k == 'LIBVA_DRIVER_NAME'}})
    lines = [line for line in result.stdout.splitlines() if line.strip().startswith('{')]
    if result.returncode != 0 or not lines:
        raise RuntimeError((result.stderr or 'pixelflux probe failed').strip().splitlines()[-1:])
    return {str(k): str(v) for k, v in json.loads(lines[-1]).items()}


def ordered(primary, hardware):
    """The SELKIES_ENCODER list: the default, the GPU's codecs, the rest, JPEG last."""
    items = [primary]
    items += [CODEC_ENCODER[c] for c in HARDWARE_ORDER if c in hardware]
    items += list(STANDARD_ORDER)
    out = []
    for item in items:
        if item not in out:
            out.append(item)
    if primary != 'jpeg':
        out.remove('jpeg')
        out.append('jpeg')
    return out


def choose(env, devices, probe, inspect=lambda env, devices: {}):
    """Decide the encoder list. Returns a status dict; `env_writes` holds the variables to export."""
    requested = (env.get('WEHARBOR_ENCODER') or 'auto').strip().lower()
    status = {'requested': requested, 'gpu_devices': devices, 'hardware': {}, 'env_writes': {}}
    explicit = (env.get('SELKIES_ENCODER') or '').strip()
    if explicit:
        status.update(source='SELKIES_ENCODER', selected=explicit.split(',')[0].strip(), allowed=explicit,
                      reason='SELKIES_ENCODER is set; WeHarbor leaves it as is')
        return status
    hardware = {}
    va = inspect(env, devices) if devices else {}
    if va:
        status['va'] = va
        if va.get('export_driver'):
            status['env_writes']['LIBVA_DRIVER_NAME'] = va['export_driver']
            env = {**env, 'LIBVA_DRIVER_NAME': va['export_driver']}
    if devices and requested != 'software':
        try:
            hardware = probe(env)
        except Exception as error:  # a broken driver must not stop the desktop
            status['probe_error'] = str(error)[:300]
    if not hardware and va.get('va_encode') and va.get('abc_access') is not False:
        hardware = {codec: 'vaapi (vainfo)' for codec in va['va_encode'] if codec in CODEC_ENCODER}
    status['hardware'] = hardware
    if va and va.get('abc_access') is False:
        status.setdefault('warnings', []).append(f"user abc cannot open {va['node']}; check the device group/permissions "
                             '(the host render group GID must be readable)')
    if requested not in ('auto', '') and requested not in ALIASES:
        status.setdefault('warnings', []).append(f'Unknown WEHARBOR_ENCODER={requested!r}; using auto')
        requested = 'auto'
    if requested in ('auto', ''):
        if 'h264' in hardware:
            primary, reason = 'h264enc', f'GPU encodes H.264 ({hardware["h264"]})'
        elif hardware:
            codec = next((c for c in HARDWARE_ORDER if c in hardware), None)
            if codec:
                primary, reason = CODEC_ENCODER[codec], f'GPU encodes {codec.upper()} ({hardware[codec]}) but not H.264'
            else:
                primary, reason = 'h264enc', 'GPU offers no codec Selkies streams; software H.264'
        elif devices:
            primary, reason = 'h264enc', 'GPU present but no hardware encoder usable; software H.264 (x264)'
        else:
            primary, reason = 'h264enc', 'no GPU; software H.264 (x264)'
        source = 'auto'
    else:
        primary, source = ALIASES[requested], 'WEHARBOR_ENCODER'
        reason = f'pinned by WEHARBOR_ENCODER={requested}'
        if requested == 'software':
            reason = 'software H.264 forced (WEHARBOR_ENCODER=software)'
            if not (env.get('SELKIES_USE_CPU') or '').strip():
                status['env_writes']['SELKIES_USE_CPU'] = 'true'
    allowed = ordered(primary, hardware if requested != 'software' else {})
    codec = next((c for c, e in CODEC_ENCODER.items() if e == primary), 'jpeg' if primary == 'jpeg' else 'h264')
    status.update(source=source, selected=primary, allowed=','.join(allowed), reason=reason,
                  hardware_selected=bool(hardware.get(codec)) and requested != 'software')
    status['env_writes']['SELKIES_ENCODER'] = status['allowed']
    return status


def main():
    env = dict(os.environ)
    status = choose(env, gpu_devices(), probe_hardware, va_inspect)
    for name, value in status.pop('env_writes').items():
        try:
            (ENV_DIR / name).write_text(value)
        except OSError as error:
            print(f'[weharbor-encoder] cannot export {name}: {error}', file=sys.stderr)
            return 0
    try:
        STATUS.parent.mkdir(parents=True, exist_ok=True)
        STATUS.write_text(json.dumps(status, ensure_ascii=False, indent=2) + '\n')
        STATUS.chmod(0o644)
    except OSError:
        pass
    kind = 'set by SELKIES_ENCODER' if status['source'] == 'SELKIES_ENCODER' else \
        'hardware' if status.get('hardware_selected') else 'software'
    print(f"[weharbor-encoder] default {status['selected']} ({kind}); allowed {status['allowed']}; {status['reason']}")
    for warning in status.get('warnings', []):
        print('[weharbor-encoder] warning: ' + warning)
    va = status.get('va') or {}
    if va:
        print(f"[weharbor-encoder] VA-API {va.get('node')}: vendor {va.get('vendor')}, driver {va.get('driver')}, "
              f"encode {','.join(va.get('va_encode') or []) or 'none'}, abc access {va.get('abc_access')}"
              + (f", error {va['va_error']}" if va.get('va_error') else ''))
    if status.get('probe_error'):
        print('[weharbor-encoder] hardware probe failed: ' + status['probe_error'])
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:  # never block container start
        print(f'[weharbor-encoder] {error}; Selkies keeps its default encoder', file=sys.stderr)
        sys.exit(0)
