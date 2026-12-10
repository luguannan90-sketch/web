#!/usr/bin/env python3
"""把现有山海文献库一次性导入 Supabase。"""
import hashlib
import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

import requests

ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = ROOT / '.env.local'
LIBRARY = Path(os.environ.get(
    'LIBRARY_ROOT',
    '/Users/paopaolong/Documents/Codex/2026-12-09/new-chat-2/山海文献库'
))
INVITE = os.environ.get('INVITE_CODE', 'DTW8VS')


def load_env():
    env = {}
    if ENV_FILE.exists():
        for raw in ENV_FILE.read_text(encoding='utf-8').splitlines():
            line = raw.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            k, v = line.split('=', 1)
            env[k.strip()] = v.strip()
    return env


ENV = load_env()
BASE = (os.environ.get('SUPABASE_URL') or ENV.get('SUPABASE_URL', '')).rstrip('/')
KEY = os.environ.get('SUPABASE_SECRET_KEY') or ENV.get('SUPABASE_SECRET_KEY', '')

if not BASE:
    sys.exit('缺少 SUPABASE_URL')
if not KEY:
    sys.exit('缺少 SUPABASE_SECRET_KEY，请先在 .env.local 里填写 Secret key')

HEADERS = {'apikey': KEY, 'Authorization': f'Bearer {KEY}'}
JSON_HEADERS = {**HEADERS, 'Content-Type': 'application/json', 'Prefer': 'return=representation'}


def api(path, method='GET', **kwargs):
    res = requests.request(method, BASE + path, headers=JSON_HEADERS, timeout=60, **kwargs)
    if not res.ok:
        raise RuntimeError(f'{res.status_code} {res.text[:400]}')
    return res.json() if res.text.strip() else None


def find_workspace():
    rows = api(f'/rest/v1/workspaces?invite_code=eq.{quote(INVITE)}&select=id,name')
    if not rows:
        sys.exit(f'找不到邀请码为 {INVITE} 的文献库，请先执行 schema.sql')
    return rows[0]


def upload_pdf(workspace_id, paper_id, rel_path, expected_sha):
    abs_path = LIBRARY / rel_path
    if not abs_path.exists():
        raise RuntimeError(f'找不到 PDF：{abs_path}')
    data = abs_path.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    if expected_sha and sha != expected_sha:
        print('  ! 内容指纹与索引不一致，按实际文件上传')
    name = abs_path.name
    storage_path = f'{workspace_id}/{paper_id}/doc-{sha[:12]}.pdf'
    encoded = '/'.join(quote(part, safe='') for part in storage_path.split('/'))
    res = requests.post(
        f'{BASE}/storage/v1/object/papers/{encoded}',
        headers={**HEADERS, 'Content-Type': 'application/pdf', 'x-upsert': 'true'},
        data=data,
        timeout=300,
    )
    if not res.ok:
        raise RuntimeError(f'上传失败 {res.status_code} {res.text[:300]}')
    return storage_path, name, sha, len(data)


def main():
    ws = find_workspace()
    catalog = json.loads((LIBRARY / '.shanhai/catalog.json').read_text(encoding='utf-8'))
    reviews = json.loads((LIBRARY / '.shanhai/reviews.json').read_text(encoding='utf-8'))

    added = skipped = docs_added = 0
    failures = []

    for index, paper in enumerate(catalog, 1):
        review = reviews.get(paper['id'], {})
        label = f"[{index}/{len(catalog)}] {review.get('title_zh') or paper.get('title_zh') or paper['id']}"
        try:
            existing = api(
                f"/rest/v1/papers?workspace_id=eq.{ws['id']}"
                f"&source_id=eq.{quote(paper['id'])}&select=id"
            )
            if existing:
                paper_id = existing[0]['id']
                skipped += 1
                print(f'{label} · 题录已存在，跳过')
            else:
                publication = ' · '.join(x for x in [
                    review.get('publication_status'),
                    ('正式发表 DOI: ' + review['publication_doi']) if review.get('publication_doi') else '',
                    review.get('publication_url'),
                ] if x)
                row = {
                    'workspace_id': ws['id'],
                    'source_id': paper['id'],
                    'title_zh': review.get('title_zh') or paper.get('title_zh'),
                    'title_en': review.get('title_en') or paper.get('title_en'),
                    'year': review.get('year') or paper.get('year'),
                    'journal': review.get('journal') or paper.get('journal'),
                    'journal_abbr': review.get('journal_abbr') or paper.get('journal_abbr'),
                    'authors': review.get('authors') or paper.get('authors') or [],
                    'tags': review.get('tags') or paper.get('tags') or [],
                    'category': paper.get('category') or '待核实',
                    'doi': review.get('doi') or paper.get('doi'),
                    'arxiv_id': review.get('arxiv_id') or paper.get('arxiv_id'),
                    'volume': review.get('volume'),
                    'issue': review.get('issue'),
                    'article_number': review.get('article_number'),
                    'pages': review.get('pages'),
                    'abstract_zh': review.get('abstract_zh') or paper.get('abstract_zh'),
                    'publication_status': publication or None,
                    'evidence': review.get('evidence') or paper.get('evidence'),
                }
                inserted = api('/rest/v1/papers?select=*', method='POST', json=row)
                paper_id = inserted[0]['id']
                added += 1
                print(f'{label} · 题录已写入')

            for doc in paper.get('docs', []):
                dup = api(
                    f"/rest/v1/paper_docs?workspace_id=eq.{ws['id']}"
                    f"&sha256=eq.{doc['sha256']}&select=id"
                )
                if dup:
                    print('  · 附件已存在，跳过')
                    continue
                storage_path, name, sha, size = upload_pdf(
                    ws['id'], paper_id, doc['path'], doc.get('sha256')
                )
                api('/rest/v1/paper_docs', method='POST', json={
                    'paper_id': paper_id,
                    'workspace_id': ws['id'],
                    'storage_path': storage_path,
                    'file_name': name,
                    'role': doc.get('role', 'main'),
                    'sha256': sha,
                    'size_bytes': size,
                })
                docs_added += 1
                print(f'  · 已上传 {name} ({size / 1024 / 1024:.1f} MB)')
        except Exception as exc:  # noqa: BLE001
            failures.append((label, str(exc)))
            print(f'{label} · 失败：{exc}')

    print('\n========== 导入结果 ==========')
    print(f"文献库：{ws['name']} ({ws['id']})")
    print(f'题录新增：{added}，题录已存在：{skipped}')
    print(f'PDF 新增：{docs_added}')
    print(f'失败：{len(failures)}')
    for label, error in failures:
        print(f'  - {label}: {error}')
    if failures:
        sys.exit(1)


if __name__ == '__main__':
    main()
