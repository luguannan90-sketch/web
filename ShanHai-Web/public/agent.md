# 山海在线文献库 · 智能体使用说明

站点：https://shanhai.traesite.cn

当用户说「把这个网站上的文献添加一下」「把某篇 PDF 加进去」「更新某篇文献的标签/摘要」时，按下面的流程操作。网站本身是阅读界面，新增和修改通过客户端脚本完成。

## 1. 先确认三件事

- **邀请码**：6 位字母数字，由管理员提供。没有邀请码无法写入，先问用户。
- **PDF 路径**：用户给的文件夹或文件，可能在任意位置。
- **要更新哪一篇**：标题或文献 ID；新增不需要。

不要向用户索要管理员密钥。这个流程只需要邀请码，脚本里只有公开的 anon key。

## 2. 准备脚本

```bash
curl -O https://shanhai.traesite.cn/client_upload.py
pip install requests
```

脚本可以放在任意目录，不依赖网站项目。

## 3. 查看库里已有的文献

```bash
python3 client_upload.py --code <邀请码> --list
python3 client_upload.py --code <邀请码> --list --json
python3 client_upload.py --code <邀请码> --list --query "铁电"
```

`--json` 输出便于解析，每条包含 `id`、`title_zh`、`year`、`journal`、`category`、`tags`、`authors`、`doi`、`abstract_zh`。

## 4. 新增文献

1. 逐篇读 PDF 的题名页、摘要和方法，判断：
   - 分类 `category`（尽量用库里已有分类；没有合适的再新建）
   - 主题标签 `tags`（包括实际用到的软件，如 VASP、MACE）
   - 中文题名、英文原题、作者、DOI、3–5 句中文摘要
2. 生成 `metadata.json`，按文件名对应：

```json
{
  "文件名.pdf": {
    "category": "铁电与多铁",
    "tags": ["铁电", "机器学习势", "MACE"],
    "title_zh": "中文题名",
    "title_en": "English title",
    "year": "2026",
    "journal": "期刊名",
    "authors": ["作者1", "作者2"],
    "doi": "10.xxxx/xxxx",
    "abstract_zh": "3–5 句中文摘要"
  }
}
```

3. 先预览，让用户确认：

```bash
python3 client_upload.py --code <邀请码> --folder "<PDF目录>" --metadata metadata.json --dry-run
```

4. 用户确认后去掉 `--dry-run` 正式上传：

```bash
python3 client_upload.py --code <邀请码> --folder "<PDF目录>" --metadata metadata.json
```

重复文件会自动跳过；超过 50MB 的文件会跳过并提示。

## 5. 更新已有文献

1. 先 `--list --json` 找到文献 ID。
2. 写 `update.json`，只放要改的字段：

```json
{
  "category": "机器学习势",
  "tags": ["DFT", "MACE"],
  "abstract_zh": "更新后的中文摘要。"
}
```

3. 执行更新：

```bash
python3 client_upload.py --code <邀请码> --update --paper-id <文献ID> --metadata update.json
```

也可以按标题精确匹配：

```bash
python3 client_upload.py --code <邀请码> --update --title "中文题名" --metadata update.json
```

## 6. 完成后

- 网站索引会自动更新，不需要额外操作。
- 向用户报告：新增、跳过、失败、更新各多少。
- 不要输出任何密钥；邀请码只发给对应库的用户。

## 常见自然语言

- 「去 https://shanhai.traesite.cn/ 把 /path/a.pdf 加进去，邀请码 XXXXXX」
- 「把 /path/文献 这个文件夹批量加进山海库，邀请码 XXXXXX」
- 「把山海库里《某篇》的分类改成 XX，标签加上 YY，邀请码 XXXXXX」
- 「先列出山海库里所有铁电相关的文献，邀请码 XXXXXX」
