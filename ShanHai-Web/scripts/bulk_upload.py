#!/usr/bin/env python3
"""批量上传 PDF 到山海在线文献库。

用法：
  python3 scripts/bulk_upload.py --code DTW8VS --folder "/path/to/pdfs" --dry-run
  python3 scripts/bulk_upload.py --code DTW8VS --folder "/path/to/pdfs"

脚本读取项目根目录 .env.local 里的 SUPABASE_URL / SUPABASE_SECRET_KEY，
按文件名解析 年份-期刊-标题，自动去重，逐篇写入题录并上传 PDF。
"""
import argparse
import hashlib
import pathlib
import re
import sys
from urllib.parse import quote

import requests

ROOT = pathlib.Path(__file__).resolve().parent.parent
MAX_BYTES = 50 * 1024 * 1024


def load_env():
    env = {}
    path = ROOT / '.env.local'
    if path.exists():
        for line in path.read_text(encoding='utf-8').splitlines():
            line = line.strip()
            if line and not line.startswith('#') and '=' in line:
                key, value = line.split('=', 1)
                env[key.strip()] = value.strip()
    return env


ENV = load_env()
BASE = ENV.get('SUPABASE_URL', 'https://xvhrjpcytlanxytpohci.supabase.co').rstrip('/')
SECRET = ENV.get('SUPABASE_SECRET_KEY', '')
HEADERS = {'apikey': SECRET, 'Authorization': 'Bearer ' + SECRET}
JSON_HEADERS = {**HEADERS, 'Content-Type': 'application/json', 'Prefer': 'return=representation'}


def api(method, path, **kwargs):
    response = requests.request(method, BASE + path, headers=JSON_HEADERS, timeout=120, **kwargs)
    if not response.ok:
        raise RuntimeError(f'{response.status_code} {response.text[:280]}')
    return response.json() if response.text else None


def parse_name(stem):
    year = ''
    match = re.match(r'^((?:19|20)\d{2})(.*)$', stem)
    rest = stem
    if match:
        year = match.group(1)
        rest = match.group(2).lstrip('-_ ')
    if year:
        parts = rest.split('-', 1)
        if len(parts) == 2 and parts[0].strip():
            return year, parts[0].strip(), parts[1].strip() or stem
    return year, '', rest.strip() or stem


def find_workspace(code):
    rows = api('GET', f'/rest/v1/workspaces?select=id,name&invite_code=eq.{quote(code)}')
    if not rows:
        raise SystemExit(f'找不到邀请码为 {code} 的文献库')
    return rows[0]


def existing_doc(workspace_id, sha):
    rows = api('GET', f'/rest/v1/paper_docs?select=id&workspace_id=eq.{workspace_id}&sha256=eq.{sha}&limit=1')
    return rows[0] if rows else None


def existing_paper(workspace_id, sha):
    rows = api('GET', f'/rest/v1/papers?select=id&workspace_id=eq.{workspace_id}&source_id=eq.{sha}&limit=1')
    return rows[0] if rows else None


def upload_pdf(workspace_id, paper_id, path, sha):
    storage_path = f'{workspace_id}/{paper_id}/doc-{sha[:12]}.pdf'
    encoded = '/'.join(quote(part, safe='') for part in storage_path.split('/'))
    response = requests.post(
        BASE + '/storage/v1/object/papers/' + encoded,
        headers={**HEADERS, 'Content-Type': 'application/pdf', 'x-upsert': 'true'},
        data=path.read_bytes(),
        timeout=600,
    )
    if not response.ok:
        raise RuntimeError(f'上传失败 {response.status_code} {response.text[:200]}')
    return storage_path


def main():
    parser = argparse.ArgumentParser(description='批量上传 PDF 到山海在线文献库')
    parser.add_argument('--code', required=True, help='文献库邀请码，例如 DTW8VS')
    parser.add_argument('--folder', required=True, help='PDF 所在文件夹')
    parser.add_argument('--category', default='待核实', help='默认分类')
    parser.add_argument('--tags', default='', help='逗号分隔的标签')
    parser.add_argument('--dry-run', action='store_true', help='只预览，不写入')
    args = parser.parse_args()

    if not SECRET:
        raise SystemExit('缺少 SUPABASE_SECRET_KEY，请先配置 .env.local')

    folder = pathlib.Path(args.folder).expanduser()
    if not folder.is_dir():
        raise SystemExit(f'文件夹不存在：{folder}')

    files = sorted(p for p in folder.rglob('*') if p.is_file() and p.suffix.lower() == '.pdf')
    if not files:
        raise SystemExit('文件夹里没有 PDF')

    workspace = find_workspace(args.code)
    tags = [x.strip() for x in args.tags.split(',') if x.strip()]
    print(f'文献库：{workspace["name"]}（{args.code}）')
    print(f'待处理：{len(files)} 个 PDF')
    print('-' * 60)

    uploaded = skipped = failed = 0
    for index, path in enumerate(files, 1):
        try:
            size = path.stat().st_size
            if size > MAX_BYTES:
                failed += 1
                print(f'[{index}/{len(files)}] 跳过：超过 50MB · {path.name}')
                continue
            data = path.read_bytes()
            sha = hashlib.sha256(data).hexdigest()
            year, journal, title = parse_name(path.stem)

            if args.dry_run:
                print(f'[{index}/{len(files)}] {year or "----"} | {journal or "未识别期刊"} | {title} | {size / 1024 / 1024:.1f} MB')
                continue

            if existing_doc(workspace['id'], sha):
                skipped += 1
                print(f'[{index}/{len(files)}] 已存在，跳过 · {path.name}')
                continue

            row = existing_paper(workspace['id'], sha)
            if row:
                paper_id = row['id']
            else:
                created = api('POST', '/rest/v1/papers?select=*', json={
                    'workspace_id': workspace['id'],
                    'source_id': sha,
                    'title_zh': title,
                    'year': year,
                    'journal': journal,
                    'authors': [],
                    'tags': tags,
                    'category': args.category,
                })
                paper_id = created[0]['id']

            storage_path = upload_pdf(workspace['id'], paper_id, path, sha)
            api('POST', '/rest/v1/paper_docs', json={
                'paper_id': paper_id,
                'workspace_id': workspace['id'],
                'storage_path': storage_path,
                'file_name': path.name,
                'role': 'main',
                'sha256': sha,
                'size_bytes': size,
            })
            uploaded += 1
            print(f'[{index}/{len(files)}] 已上传 · {title}')
        except Exception as exc:
            failed += 1
            print(f'[{index}/{len(files)}] 失败 · {path.name} · {exc}')

    print('-' * 60)
    if args.dry_run:
        print(f'预览完成：{len(files)} 个文件，未写入')
    else:
        print(f'完成：上传 {uploaded}，跳过 {skipped}，失败 {failed}')
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
