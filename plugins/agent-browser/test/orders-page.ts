/**
 * The page the panel's tests open and its pictures show: the kind of page a dev server serves, small enough to read here.
 * Its button and its field are where `ordersControls` says, in its own pixels, at a desk and on a phone; its title says
 * what was done to it, and its console holds one warning.
 */
export const ordersControls = { add: { x: 90, y: 120 }, search: { x: 90, y: 180 } }

const row = ([id, who, what, state]: readonly [string, string, string, string]) =>
  `<tr><td>${id}</td><td>${who}</td><td>${what}</td><td><span class="${state.toLowerCase()}">${state}</span></td></tr>`

const rows = (
  [
    ['1042', 'Ada Lovelace', 'Flat white, 2', 'Paid'],
    ['1041', 'Alan Turing', 'Filter, 1', 'Waiting'],
    ['1040', 'Grace Hopper', 'Beans, 500 g', 'Sent'],
    ['1039', 'Ada Lovelace', 'Espresso, 3', 'Sent'],
    ['1038', 'Edsger Dijkstra', 'Decaf, 1', 'Paid'],
    ['1037', 'Barbara Liskov', 'Beans, 1 kg', 'Sent'],
  ] as const
)
  .map(row)
  .join('')

export const ordersPage = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Orders</title>
<style>*{box-sizing:border-box}body{margin:0;padding:0 24px;font:15px/1.4 system-ui;color:#1f2328;background:#fff}
h1{margin:0;padding-top:28px;height:98px;font-size:26px}h1 small{display:block;font-size:14px;font-weight:400;color:#59636e}
button,input{display:block;width:240px;height:44px;margin:0 0 16px;border-radius:6px;font:inherit}
button{border:0;background:#0b7a53;color:#fff;font-weight:600}input{padding:0 12px;border:1px solid #d1d9e0}input:focus{outline:2px solid #0b7a53}
table{width:100%;max-width:760px;border-collapse:collapse}th,td{padding:11px 8px 11px 0;border-bottom:1px solid #e4e8ec;text-align:left}th{font-size:13px;color:#59636e}
span{padding:2px 8px;border-radius:4px;font-size:13px}.paid{background:#dcf5e7;color:#0a5c3e}.waiting{background:#fff1cf;color:#7a4d00}.sent{background:#e2ecfd;color:#1c4a94}</style>
<h1>Orders <small>Corner Coffee, today</small></h1><button>Add an order</button><input aria-label="Search" placeholder="Search orders">
<table><thead><tr><th>No.</th><th>Customer</th><th>Order</th><th>State</th></tr></thead><tbody>${rows}</tbody></table>
<script>
const body = document.querySelector('tbody')
document.querySelector('button').onclick = () => {
  body.insertAdjacentHTML('afterbegin', '${row(['1043', 'Margaret Hamilton', 'Cortado, 1', 'Waiting'])}')
  document.title = 'Orders: 7'
}
document.querySelector('input').oninput = ({ target }) => {
  for (const each of body.rows) each.hidden = !each.textContent.toLowerCase().includes(target.value.toLowerCase())
  document.title = 'Orders: ' + target.value
}
console.warn('Stock is low', { item: 'Beans, 500 g', left: 3 })
</script>`
