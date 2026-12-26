import base64, os, shutil
def b64(p, mime):
    return 'data:%s;base64,%s' % (mime, base64.b64encode(open(p,'rb').read()).decode())
LOGO = b64('assets/logo-t.png','image/png')
MARK = b64('assets/mark-t8.png','image/png')
FAV  = b64('assets/favicon2.png','image/png')
os.makedirs('site/admin', exist_ok=True)
for src, dst in [('src/index.html','site/index.html'), ('src/admin.html','site/admin/index.html')]:
    s = open(src, encoding='utf-8').read()
    s = s.replace('__LOGO__', LOGO).replace('__MARK__', MARK).replace('__FAVICON__', FAV)
    assert '__LOGO__' not in s and '__MARK__' not in s and '__FAVICON__' not in s
    open(dst, 'w', encoding='utf-8').write(s)
    print(dst, len(s))
shutil.copy('worker_pages.js', 'site/_worker.js')
shutil.copy('src/sw.js', 'site/sw.js')
print('worker', os.path.getsize('site/_worker.js'))
print('sw', os.path.getsize('site/sw.js'))
