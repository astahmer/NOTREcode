/** A mockup set as an agent sends it: one page that draws every pick from `data-pick-<decision>`, for the browser walk. */

const files = [
  ['Release notes', 'Document', 'Today', 'doc'],
  ['Startup time, before and after', 'Chart', 'Today', 'chart'],
  ['Settings page, phone', 'Picture', 'Today', 'picture'],
  ['Migration plan', 'Document', 'Yesterday', 'doc'],
  ['Failed runs by day', 'Chart', 'Yesterday', 'chart'],
  ['New empty state', 'Picture', 'Yesterday', 'picture'],
] as const

const drawing = {
  doc: '<rect x="14" y="14" width="60" height="6"/><rect x="14" y="28" width="92" height="3"/><rect x="14" y="36" width="84" height="3"/><rect x="14" y="44" width="90" height="3"/><rect x="14" y="52" width="52" height="3"/>',
  chart:
    '<rect x="16" y="44" width="12" height="18"/><rect x="36" y="32" width="12" height="30"/><rect x="56" y="38" width="12" height="24"/><rect x="76" y="18" width="12" height="44"/>',
  picture: '<circle cx="34" cy="28" r="8"/><path d="M8 66 44 38 66 54 84 42 112 66Z"/>',
}

const card = ([name, kind, day, glyph]: (typeof files)[number], index: number) => `
<li data-day="${day}" data-anchor="file-${index + 1}"><svg viewBox="0 0 120 76" aria-hidden="true">${drawing[glyph]}</svg>
<span class="name"><b>${name}</b><small>${kind} · ${day}</small></span>
<span class="actions"><button>Open</button><button>Share</button></span><button class="more" aria-label="More for ${name}">⋯</button></li>`

const group = (day: string) =>
  `<section><h2>${day}</h2><ul>${files.flatMap((file, index) => (file[2] === day ? [card(file, index)] : [])).join('')}</ul></section>`

export const deliverablesPage = `<style>
*{box-sizing:border-box}
main{max-width:960px;margin:0 auto;padding:28px 24px;line-height:1.4}
h1{font-size:20px;margin:0}header{display:flex;align-items:center;gap:12px;margin-bottom:20px}header p{margin:2px 0 0;color:var(--notre-color-fg-muted)}
header input{margin-left:auto;width:200px;height:32px;padding:0 10px;font:inherit;color:inherit;background:none;border:1px solid var(--notre-color-border);border-radius:4px}
h2{font-size:12px;font-weight:500;color:var(--notre-color-fg-muted);margin:20px 0 6px}
ul{list-style:none;margin:0;padding:0}li{position:relative;display:flex;align-items:center;gap:12px;min-height:56px;border-top:1px solid var(--notre-color-border)}
svg{width:52px;flex:none;fill:var(--notre-color-fg-muted);background:var(--notre-color-bg-muted);border-radius:3px}
.name{display:grid;flex:1;min-width:0}.name b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}small{color:var(--notre-color-fg-muted);font-size:12px}
li{column-gap:10px}button{font:inherit;color:inherit;background:none;border:1px solid var(--notre-color-border);border-radius:4px;min-height:32px;padding:0 10px}
.actions{display:none;gap:6px}.more{display:none;border-color:transparent}
[data-pick-actions=always] .actions{display:flex}[data-pick-actions=menu] .more{display:block}
[data-pick-actions=hover] li:hover .actions,[data-pick-actions=hover][data-decision=actions] section:first-of-type li:first-child .actions{display:flex}
[data-pick-layout=grid] ul{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:20px}
[data-pick-layout=grid] li{display:grid;grid-template-columns:1fr auto;border:0;align-content:start;gap:8px}[data-pick-layout=grid] svg{width:100%;grid-column:1/-1}
[data-pick-layout=grid] .actions{grid-column:1/-1}
[data-pick-groups=none] h2{display:none}[data-pick-groups=none] section+section li:first-child{border-top:1px solid var(--notre-color-border)}
[data-pick-groups=none][data-pick-layout=grid] section+section{margin-top:20px}[data-pick-groups=none][data-pick-layout=grid] section+section li:first-child{border:0}
@media(max-width:560px){main{padding:18px 14px}header{flex-wrap:wrap}header input{width:100%;margin:0;height:40px}[data-pick-layout=grid] ul{grid-template-columns:1fr 1fr;gap:14px}li{min-height:60px}svg{width:44px}button{min-height:40px}}
</style>
<main><header data-anchor="header"><div><h1>Deliverables</h1><p>What your agents made for you.</p></div><input aria-label="Search" placeholder="Search"></header>${group('Today')}${group('Yesterday')}</main>`

export const deliverablesDecisions = [
  {
    id: 'layout',
    title: 'Layout',
    task: 'Find the file an agent made an hour ago.',
    options: [
      { id: 'list', label: 'List', description: 'One file per line: whole names, more of them on a screen.' },
      { id: 'grid', label: 'Grid', description: 'Large previews: pictures and charts are known at a glance.' },
    ],
    recommended: { option: 'grid', reason: 'Most deliverables are pictures and charts, and their names say little.' },
  },
  {
    id: 'actions',
    title: 'File actions',
    task: 'Share one file without opening it.',
    options: [
      { id: 'hover', label: 'On hover', description: 'Quiet until the pointer is on a file; a phone has no hover.' },
      { id: 'always', label: 'Always shown', description: 'Open and Share on every file.' },
      { id: 'menu', label: 'In a menu', description: 'One ⋯ button per file.' },
    ],
    recommended: { option: 'menu', reason: 'It works the same with a finger and with a mouse.' },
  },
  {
    id: 'groups',
    title: 'Grouping',
    options: [
      { id: 'day', label: 'By day', description: '' },
      { id: 'none', label: 'No groups', description: '' },
    ],
  },
]
