#!/usr/bin/env python3
"""客户端批量上传：只需要邀请码，不需要管理员密钥。

用法：
  python3 client_upload.py --code 你的6位邀请码 --folder "/path/to/pdfs"
  python3 client_upload.py --code 你的6位邀请码 --folder "/path/to/pdfs" --dry-run

脚本会匿名加入对应文献库，只能写入自己的库。
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from urllib.parse import quote

try:
    import requests
except ImportError:
    sys.exit('缺少 requests，请先运行：pip install requests')

SUPABASE_URL = 'https://xvhrjpcytlanxytpohci.supabase.co'
SUPABASE_ANON_KEY = 'sb_publishable_UJPNgJqBoVM5UMUwhTrr7g_cvcLUety'
MAX_BYTES = 50 * 1024 * 1024


def parse_name(stem):
    match = re.match(r'^((?:19|20)\d{2})[-_ ]+(.+)$', stem)
    if not match:
        return '', '', stem
    year, rest = match.group(1), match.group(2)
    parts = rest.split('-', 1)
    if len(parts) == 2 and parts[0].strip():
        return year, parts[0].strip(), parts[1].strip()
    return year, '', rest.strip()


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def auth_headers(token, json_body=True):
    headers = {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': 'Bearer ' + token,
    }
    if json_body:
        headers['Content-Type'] = 'application/json'
    return headers


def sign_in():
    response = requests.post(
        SUPABASE_URL + '/auth/v1/signup',
        headers={'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json'},
        json={'data': {}},
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'匿名登录失败 {response.status_code} {response.text[:200]}')
    token = response.json().get('access_token')
    if not token:
        raise RuntimeError('匿名登录没有返回 access_token')
    return token


def join_workspace(code, token):
    response = requests.post(
        SUPABASE_URL + '/rest/v1/rpc/join_workspace',
        headers=auth_headers(token),
        json={'p_code': code},
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'邀请码无效 {response.status_code} {response.text[:200]}')
    rows = response.json()
    if not rows:
        raise RuntimeError('邀请码无效或该库不存在')
    return rows[0]


def existing_docs(workspace_id, token):
    response = requests.get(
        SUPABASE_URL + f'/rest/v1/paper_docs?select=sha256&workspace_id=eq.{workspace_id}',
        headers=auth_headers(token, json_body=False),
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'读取库信息失败 {response.status_code} {response.text[:200]}')
    return {row['sha256'] for row in response.json() if row.get('sha256')}


def existing_paper(workspace_id, sha, token):
    response = requests.get(
        SUPABASE_URL + f'/rest/v1/papers?select=id&workspace_id=eq.{workspace_id}&source_id=eq.{sha}&limit=1',
        headers=auth_headers(token, json_body=False),
        timeout=30,
    )
    if not response.ok:
        return None
    rows = response.json()
    return rows[0]['id'] if rows else None


def load_metadata(raw_path):
    if not raw_path:
        return {}
    data = json.loads(Path(raw_path).read_text(encoding='utf-8'))
    if isinstance(data, list):
        return {row.get('file') or row.get('filename'): row for row in data if isinstance(row, dict)}
    if isinstance(data, dict):
        return data
    raise SystemExit('metadata.json 格式不对，需要对象或数组')


def create_paper(workspace_id, sha, meta, token):
    response = requests.post(
        SUPABASE_URL + '/rest/v1/papers?select=id',
        headers={**auth_headers(token), 'Prefer': 'return=representation'},
        json={
            'workspace_id': workspace_id,
            'source_id': sha,
            'title_zh': meta['title_zh'],
            'title_en': meta.get('title_en') or None,
            'year': meta.get('year') or None,
            'journal': meta.get('journal') or None,
            'journal_abbr': meta.get('journal_abbr') or None,
            'authors': meta.get('authors') or [],
            'tags': meta.get('tags') or [],
            'category': meta.get('category') or '待核实',
            'doi': meta.get('doi') or None,
            'abstract_zh': meta.get('abstract_zh') or None,
        },
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'写入题录失败 {response.status_code} {response.text[:200]}')
    return response.json()[0]['id']


def upload_pdf(workspace_id, paper_id, path, sha, token):
    storage_path = f'{workspace_id}/{paper_id}/doc-{sha[:12]}.pdf'
    encoded = '/'.join(quote(part, safe='') for part in storage_path.split('/'))
    response = requests.post(
        SUPABASE_URL + '/storage/v1/object/papers/' + encoded,
        headers={
            'apikey': SUPABASE_ANON_KEY,
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/pdf',
            'x-upsert': 'true',
        },
        data=path.read_bytes(),
        timeout=600,
    )
    if not response.ok:
        raise RuntimeError(f'上传 PDF 失败 {response.status_code} {response.text[:200]}')

    response = requests.post(
        SUPABASE_URL + '/rest/v1/paper_docs',
        headers={**auth_headers(token), 'Prefer': 'return=minimal'},
        json={
            'paper_id': paper_id,
            'workspace_id': workspace_id,
            'storage_path': storage_path,
            'file_name': path.name,
            'role': 'main',
            'sha256': sha,
            'size_bytes': path.stat().st_size,
        },
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'写入附件记录失败 {response.status_code} {response.text[:200]}')


def fetch_papers(workspace_id, token):
    response = requests.get(
        SUPABASE_URL + f'/rest/v1/papers?select=id,title_zh,title_en,year,journal,journal_abbr,category,tags,authors,doi,abstract_zh&workspace_id=eq.{workspace_id}&order=added.desc',
        headers=auth_headers(token, json_body=False),
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'读取题录失败 {response.status_code} {response.text[:200]}')
    return response.json()


def list_papers(workspace_id, token, query='', as_json=False):
    rows = fetch_papers(workspace_id, token)
    if query:
        needle = query.casefold()
        rows = [row for row in rows if
                needle in (row.get('title_zh') or '').casefold()
                or needle in (row.get('title_en') or '').casefold()
                or needle in (row.get('doi') or '').casefold()
                or needle in (row.get('category') or '').casefold()
                or any(needle in str(tag).casefold() for tag in (row.get('tags') or []))]
    if as_json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return
    if not rows:
        print('没有匹配的文献')
        return
    print(f'共 {len(rows)} 篇')
    for row in rows:
        tags = ','.join(str(tag) for tag in (row.get('tags') or []))
        print(f"{row['id']} | {row.get('year') or '----'} | {row.get('category') or '-'} | {row.get('title_zh') or row.get('title_en') or ''} | {tags or '-'}")


def load_update_metadata(raw_path):
    if not raw_path:
        raise SystemExit('更新时请提供 --metadata update.json')
    data = json.loads(Path(raw_path).read_text(encoding='utf-8'))
    if isinstance(data, dict):
        if isinstance(data.get('paper'), dict):
            return data['paper']
        known = {'title_zh', 'title_en', 'year', 'journal', 'journal_abbr', 'category', 'tags', 'authors', 'doi', 'abstract_zh'}
        if known & set(data.keys()):
            return data
        if len(data) == 1:
            only = next(iter(data.values()))
            if isinstance(only, dict):
                return only
    raise SystemExit('update.json 需要是一个对象，包含要更新的字段')


def update_paper(workspace_id, token, args):
    metadata = load_update_metadata(args.metadata)
    paper_id = args.paper_id
    if not paper_id and args.title:
        key = args.title.strip().casefold()
        rows = fetch_papers(workspace_id, token)
        matches = [row for row in rows
                   if (row.get('title_zh') or '').strip().casefold() == key
                   or (row.get('title_en') or '').strip().casefold() == key]
        if len(matches) != 1:
            raise SystemExit(f'按标题匹配到 {len(matches)} 篇，请改用 --paper-id')
        paper_id = matches[0]['id']
    if not paper_id:
        raise SystemExit('更新时请提供 --paper-id 或 --title')

    payload = {}
    for key in ('title_zh', 'title_en', 'year', 'journal', 'journal_abbr', 'category', 'doi', 'abstract_zh'):
        if key in metadata and metadata[key] is not None:
            payload[key] = metadata[key]
    for key in ('tags', 'authors'):
        if key in metadata:
            value = metadata[key]
            if isinstance(value, str):
                value = [x.strip() for x in re.split(r'[;,]', value) if x.strip()]
            payload[key] = value
    if not payload:
        raise SystemExit('没有可更新的字段')

    response = requests.patch(
        SUPABASE_URL + f'/rest/v1/papers?id=eq.{paper_id}&workspace_id=eq.{workspace_id}',
        headers={**auth_headers(token), 'Prefer': 'return=representation'},
        json=payload,
        timeout=30,
    )
    if not response.ok:
        raise RuntimeError(f'更新失败 {response.status_code} {response.text[:200]}')
    if not response.json():
        raise SystemExit('没有找到这篇文献，或没有权限')
    print(f'已更新 {paper_id}：' + ', '.join(payload.keys()))


def main():
    parser = argparse.ArgumentParser(description='山海在线文献库客户端：上传、列出、更新')
    parser.add_argument('--code', required=True, help='文献库的 6 位邀请码')
    parser.add_argument('--folder', help='上传时 PDF 所在文件夹')
    parser.add_argument('--category', default='待核实', help='默认分类')
    parser.add_argument('--tags', default='', help='逗号分隔的默认标签')
    parser.add_argument('--metadata', help='上传时为按文件名索引的对象；更新时为单个对象')
    parser.add_argument('--dry-run', action='store_true', help='只预览，不上传')
    parser.add_argument('--list', action='store_true', help='列出库里的文献')
    parser.add_argument('--query', default='', help='配合 --list 搜索标题、标签、分类或 DOI')
    parser.add_argument('--json', action='store_true', help='配合 --list 输出 JSON')
    parser.add_argument('--update', action='store_true', help='更新一篇文献的元数据')
    parser.add_argument('--paper-id', help='配合 --update 指定文献 ID')
    parser.add_argument('--title', help='配合 --update 按标题精确匹配')
    args = parser.parse_args()

    token = sign_in()
    workspace = join_workspace(args.code.strip().upper(), token)
    workspace_id = workspace['id']

    if args.list:
        if not args.json:
            print(f'文献库：{workspace.get("name", "")}（{args.code.upper()}）')
        list_papers(workspace_id, token, args.query, args.json)
        return
    if args.update:
        print(f'文献库：{workspace.get("name", "")}（{args.code.upper()}）')
        update_paper(workspace_id, token, args)
        return

    if not args.folder:
        raise SystemExit('上传时请提供 --folder')
    metadata = load_metadata(args.metadata)
    folder = Path(args.folder).expanduser()
    if not folder.is_dir():
        raise SystemExit(f'文件夹不存在：{folder}')
    files = sorted(p for p in folder.rglob('*') if p.is_file() and p.suffix.lower() == '.pdf')
    if not files:
        raise SystemExit('文件夹里没有 PDF')

    tags = [x.strip() for x in args.tags.split(',') if x.strip()]
    print(f'文献库：{workspace.get("name", "")}（{args.code.upper()}）')
    print(f'待处理：{len(files)} 个 PDF')
    print('-' * 60)

    known = existing_docs(workspace_id, token)
    uploaded = skipped = failed = 0
    for index, path in enumerate(files, 1):
        try:
            size = path.stat().st_size
            if size > MAX_BYTES:
                failed += 1
                print(f'[{index}/{len(files)}] 跳过：超过 50MB · {path.name}')
                continue
            sha = sha256(path)
            parsed_year, parsed_journal, parsed_title = parse_name(path.stem)
            raw = metadata.get(path.name) or metadata.get(path.stem) or {}
            item_tags = raw.get('tags') or tags
            if isinstance(item_tags, str):
                item_tags = [x.strip() for x in item_tags.split(',') if x.strip()]
            item_authors = raw.get('authors') or []
            if isinstance(item_authors, str):
                item_authors = [x.strip() for x in item_authors.split(';') if x.strip()]
            meta = {
                'title_zh': raw.get('title_zh') or raw.get('title') or parsed_title,
                'title_en': raw.get('title_en') or '',
                'year': raw.get('year') or parsed_year,
                'journal': raw.get('journal') or parsed_journal,
                'journal_abbr': raw.get('journal_abbr') or '',
                'authors': item_authors,
                'tags': item_tags,
                'category': raw.get('category') or args.category,
                'doi': raw.get('doi') or '',
                'abstract_zh': raw.get('abstract_zh') or '',
            }

            if args.dry_run:
                print(f'[{index}/{len(files)}] {meta["category"]} | {meta["year"] or "----"} | {meta["journal"] or "未识别期刊"} | {meta["title_zh"]} | {",".join(meta["tags"]) or "-"} | {size / 1024 / 1024:.1f} MB')
                continue

            if sha in known:
                skipped += 1
                print(f'[{index}/{len(files)}] 已存在，跳过 · {path.name}')
                continue

            paper_id = existing_paper(workspace_id, sha, token)
            if not paper_id:
                paper_id = create_paper(workspace_id, sha, meta, token)
            upload_pdf(workspace_id, paper_id, path, sha, token)
            known.add(sha)
            uploaded += 1
            print(f'[{index}/{len(files)}] 已上传 · {meta["title_zh"]}')
        except Exception as exc:
            failed += 1
            print(f'[{index}/{len(files)}] 失败 · {path.name} · {exc}')

    print('-' * 60)
    if args.dry_run:
        print(f'预览完成：{len(files)} 个文件，未上传')
    else:
        print(f'完成：上传 {uploaded}，跳过 {skipped}，失败 {failed}')
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
