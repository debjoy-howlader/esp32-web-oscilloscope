"""Client for the remote harness daemon: writes a command file into cmd/ and waits for out/NAME.json.

    python3 rc.py DIR steps.json            (DIR = the folder holding remote.py, cmd/ and out/)
    python3 rc.py DIR '{"steps":[...]}'     (inline JSON)
    python3 rc.py DIR status                (print status.json)
Options: --timeout S (default 120), --name NAME, --brief (print one line per step)
"""
import json, os, sys, time


def main():
    a = sys.argv[1:]
    opt = {'timeout': 120, 'name': None, 'brief': False}
    args = []
    i = 0
    while i < len(a):
        if a[i] == '--timeout':
            opt['timeout'] = float(a[i + 1]); i += 2
        elif a[i] == '--name':
            opt['name'] = a[i + 1]; i += 2
        elif a[i] == '--brief':
            opt['brief'] = True; i += 1
        else:
            args.append(a[i]); i += 1
    d, spec = args[0], args[1]
    if spec == 'status':
        print(open(os.path.join(d, 'status.json')).read())
        return
    cmd = json.loads(spec) if spec.lstrip().startswith('{') else json.load(open(spec))
    name = opt['name'] or time.strftime('c%Y%m%d-%H%M%S-') + '%03d' % (int(time.time() * 1000) % 1000)
    tmp = os.path.join(d, 'cmd', name + '.tmp')
    with open(tmp, 'w') as f:
        json.dump(cmd, f)
    os.replace(tmp, os.path.join(d, 'cmd', name + '.json'))
    out = os.path.join(d, 'out', name + '.json')
    t0 = time.time()
    while time.time() - t0 < opt['timeout']:
        if os.path.exists(out):
            try:
                r = json.load(open(out))
            except Exception:
                time.sleep(0.2)
                continue
            if opt['brief']:
                print('%s ok=%s %.1fs' % (name, r.get('ok'), r.get('secs', 0)))
                for s in r.get('steps', []):
                    v = json.dumps(s.get('result'), default=str)
                    print(' %2d %-8s %-14s %s %s' % (s['i'], s['op'], s.get('id') or s.get('label') or '', 'ok ' if s['ok'] else 'ERR', (s.get('error') or v)[:300]))
            else:
                print(json.dumps(r, indent=1))
            return
        time.sleep(0.25)
    print('timeout waiting for', out)
    sys.exit(2)


if __name__ == '__main__':
    main()
