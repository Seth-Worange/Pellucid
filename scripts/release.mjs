import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const files = ['apps/desktop/package.json', 'apps/extension/package.json'];

export function bump(version, part) {
  const index = ['major', 'minor', 'patch'].indexOf(part);
  if (index < 0 || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('需要稳定版本号及 patch、minor 或 major');
  const numbers = version.split('.').map(Number);
  numbers[index]++;
  // Chrome manifest version components must fit in 16 bits.
  if (numbers[index] > 65535) throw Error('超出扩展版本号范围');
  return numbers.map((value, i) => i > index ? 0 : value).join('.');
}

export function releaseNotes(messages, draft) {
  if (draft !== undefined) {
    const sections = draft.trim().split(/^## 简体中文\s*$/m);
    const count = part => part.match(/^- \S/gm)?.length ?? 0;
    if (!sections[0].startsWith('## English\n') || sections.length !== 2 || !count(sections[0]) || count(sections[0]) !== count(sections[1])) {
      throw Error('Release notes must have matching English and 简体中文 bullet lists');
    }
    return draft.trim();
  }
  const notes = new Set();
  for (const message of messages) {
    const entries = [...message.matchAll(/^Release-note:[ \t]*(.+)$/gim)].map(match => match[1].trim());
    const title = message.trim().split('\n')[0];
    if (!entries.length && !/^(ci|build|chore|test|docs)(\(.+?\))?!?:/i.test(title)) {
      entries.push(title.replace(/^(feat|fix|perf|refactor)(\(.+?\))?!?:\s*/i, ''));
    }
    for (const line of entries) if (line && line !== '-') notes.add('- ' + line);
  }
  if (!notes.size) throw Error('未找到可发布的变更，请在提交正文中添加 Release-note: 更新说明');
  return "## What's new\n\n" + [...notes].join('\n');
}

export function releaseCommitArgs(tag, amend, remoteHead, parents, publishedRefs) {
  if (!amend) return ['commit', '-m', 'chore: release ' + tag, '--', ...files];
  if (!remoteHead || parents !== remoteHead || publishedRefs) {
    throw Error('单提交发布只允许合并远端 main 之上的一个未推送、未打标签的普通提交');
  }
  return ['commit', '--amend', '--no-edit', '--', ...files];
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    publish: { type: 'boolean' }, amend: { type: 'boolean' },
  } });
  if (positionals.length > 1) throw Error('仅指定一个升级级别');
  const sources = files.map(file => readFileSync(resolve(root, file), 'utf8'));
  const current = JSON.parse(sources[0]).version;
  const next = bump(current, positionals[0] ?? 'patch');
  const tag = 'v' + next;
  if (JSON.parse(sources[1]).version !== current) throw Error('桌面与扩展版本不一致');
  if (git('branch', '--show-current') !== 'main' || git('status', '--porcelain')) throw Error('请先将改动提交到 main 并保持工作区干净');
  const last = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*');
  if (last !== 'v' + current || git('tag', '--list', tag)) throw Error('当前版本与标签不一致，请先检查上次发布');
  const draft = resolve(root, 'docs/releases', tag + '.md');
  const notes = releaseNotes(git('log', '--reverse', '--no-merges', '--format=%B%x00', last + '..HEAD').split('\0'),
    existsSync(draft) ? readFileSync(draft, 'utf8').replaceAll('\r\n', '\n') : undefined);
  console.log(tag + '\n' + notes);
  if (!values.publish) return;
  if (!existsSync(draft)) throw Error('Add bilingual release notes to docs/releases/' + tag + '.md before publishing');
  git('ls-files', '--error-unmatch', 'docs/releases/' + tag + '.md');

  const remote = git('ls-remote', 'origin', 'refs/heads/main', 'refs/tags/' + tag, 'refs/tags/' + last + '^{}');
  if (!remote.includes(git('rev-parse', last + '^{commit}') + '\trefs/tags/' + last + '^{}') ||
      remote.includes('\trefs/tags/' + tag + '\n') || remote.endsWith('\trefs/tags/' + tag)) throw Error('远端标签不符');
  const head = remote.split('\n').find(line => line.endsWith('\trefs/heads/main'))?.split('\t')[0];
  if (!head) throw Error('找不到远端 main');
  git('merge-base', '--is-ancestor', head, 'HEAD');
  const commit = releaseCommitArgs(tag, values.amend, head, git('show', '-s', '--format=%P', 'HEAD'),
    git('for-each-ref', '--contains=HEAD', '--format=%(refname)', 'refs/remotes', 'refs/tags'));
  const updated = sources.map(source => {
    const result = source.replace(/("version"\s*:\s*")[^"]+"/, (_, prefix) => prefix + next + '"');
    if (JSON.parse(result).version !== next) throw Error('版本变更失败');
    return result;
  });
  files.forEach((file, i) => writeFileSync(resolve(root, file), updated[i]));
  git(...commit);
  git('tag', '-a', tag, '--cleanup=whitespace', '-m', 'Pellucid ' + tag, '-m', notes);
  git('push', '--atomic', 'origin', 'refs/heads/main', 'refs/tags/' + tag);
  console.log('已推送 ' + tag + '，请查看 GitHub Actions 构建结果。');
}

if (import.meta.main) main();
