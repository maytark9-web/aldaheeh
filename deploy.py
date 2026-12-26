import hashlib, json, os, subprocess, sys
base = sys.argv[1] if len(sys.argv) > 1 else '/workspace/aldaheeh/site'
proj = sys.argv[2] if len(sys.argv) > 2 else 'daheeh'
tok = open('/home/sandbox/.vault/cloudflare-api-token-677521/password').read().strip()
acc = '1deda2e28b5b877db23da901316967cb'
files = {}
for root, _, fs in os.walk(base):
    for f in fs:
        p = os.path.join(root, f)
        rel = '/' + os.path.relpath(p, base).replace(os.sep, '/')
        files[rel] = open(p, 'rb').read()
manifest = {k: hashlib.md5(v).hexdigest() for k, v in files.items()}
args = ['curl', '-s', '-X', 'POST', '-H', 'Authorization: Bearer ' + tok, '-F', 'manifest=' + json.dumps(manifest)]
for k, v in files.items():
    h = manifest[k]
    tmp = '/tmp/up_' + hashlib.md5(k.encode()).hexdigest()
    open(tmp, 'wb').write(v)
    args += ['-F', h + '=@' + tmp]
args.append('https://api.cloudflare.com/client/v4/accounts/%s/pages/projects/%s/deployments' % (acc, proj))
out = subprocess.run(args, capture_output=True, text=True)
try:
    j = json.loads(out.stdout)
except Exception:
    print(out.stdout[:600] or out.stderr[:600]); sys.exit(1)
if j.get('success'):
    r = j['result']
    print(json.dumps({'ok': True, 'url': r.get('url'), 'id': r.get('id'), 'stage': (r.get('latest_stage') or {}).get('status')}, ensure_ascii=False))
else:
    print(json.dumps(j.get('errors'), ensure_ascii=False)[:600]); sys.exit(1)
