# الدحيح — منصة مذاكرة

منصة مذاكرة عربية (RTL) للصفوف الإعدادية والثانوية، بواجهتين على نفس المخزن:

- **منصة الطالب**: `/` — الصف ← المادة ← الوحدات ← الدروس، فيديو يوتيوب + ملخص + اختبار بيتصحح فورًا،
  نسبة تقدم، درجات، حضور، بحث، حساب على الجهاز مع سجل على السيرفر، وضع ليلي/نهاري.
- **لوحة النشر**: `/admin/` — إضافة الوحدات والدروس والفيديوهات والملخصات والأسئلة والامتحانات والحصص،
  وتحصيل الحضور، وسجل كل طالب (بحث بالاسم أو برقم الموبايل).

## البنية

| الملف | الوظيفة |
| --- | --- |
| `index.html` | منصة الطالب (ملف واحد، كل الأصول مضمّنة) |
| `admin/index.html` | لوحة النشر (ملف واحد) |
| `_worker.js` | Cloudflare Pages Function: يخدم `/api/content` و`/api/student/*` و`/api/admin/*` ويحوّل الباقي للملفات |
| `src/student.html`, `src/admin.html` | المصدر قبل تضمين الصور |
| `build.py` | يبني `index.html` و`admin/index.html` من `src/` + `assets/` |
| `assets/` | الشعار والأيقونة |

## التخزين

- Cloudflare KV namespace باسم `daheeh-content`:
  - `content` — المنهج المنشور (صفوف/مواد/وحدات/دروس/حصص/امتحانات).
  - `student:<phone>` — سجل كل طالب: الاسم، الرقم، الصف، التقدم، الدرجات، الحضور.
- كود النشر (`ADMIN_KEY`) متغير بيئة على مشروع Pages، مش في الكود.

## الواجهات

```
GET  /api/content                 المنهج المنشور (عام)
PUT  /api/content                 نشر المنهج (كود النشر)
POST /api/student/sync            رفع/دمج تقدم الطالب (phone + auth)
GET  /api/student/record          سجل الطالب نفسه فقط (x-phone + x-auth)
GET  /api/admin/students          قائمة الطلاب (كود النشر)
GET  /api/admin/student?phone=    سجل طالب كامل (كود النشر)
POST /api/admin/attendance        تسجيل حضور/غياب حصة
GET  /api/admin/attendance?sessionId=
```

`auth` هو SHA-256 للرقم + كلمة السر، بيتحسب في المتصفح؛ كلمة السر نفسها مش بتتبعت ولا بتتخزن.

## النشر

- المنصة: Cloudflare Pages (مشروع `daheeh`) — `https://daheeh.pages.dev/`
- نسخة ثانية للطالب على GitHub Pages تقرأ نفس مخزن Cloudflare.
- النشر من الجهاز: `python3 build.py` ثم `wrangler pages deploy site --project-name daheeh`.
