'use strict';
// Verified bottle index and local business date.
const crypto = require('node:crypto');
const text = v => String(v ?? '').normalize('NFKC').trim();
const hash = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const day = value => {
 const n = Number(value);
 if (!Number.isFinite(n) || n <= 0) throw new Error('缺少有效时间戳');
 return new Date(n + 8 * 3600000).toISOString().slice(0,10);
};
function buildIndex(source) {
 const candidates = source.记录.filter(r => r.浏览标签查询?.核对结论 === '标签号、产品编号及此前App内部编号均匹配');
 const rows = candidates.map(r => ({
  bottle_no: text(r.Excel来源.单位内编号), source_product_no: text(r.Excel来源.产品编号),
  product_no: text(r.浏览标签查询.App信息.产品编号), regulator_inner_no: text(r.浏览标签查询.App信息.内部编号),
  tag: text(r.浏览标签查询.App信息.标签号), medium: text(r.浏览标签查询.App信息.充装介质),
  next_inspection: text(r.浏览标签查询.App信息.下次检验日期), status: text(r.浏览标签查询.App信息.气瓶状态),
  verified_at: r.浏览标签查询.查询时间, source_sheet: r.Excel来源.工作表, source_row: r.Excel来源.行号
 }));
 const keys = ['bottle_no','product_no','tag'];
 const counts = Object.fromEntries(keys.map(k => [k,new Map()]));
 for (const r of rows) for (const k of keys) counts[k].set(r[k], (counts[k].get(r[k]) || 0)+1);
 const records=[], blocked=[];
 for (const r of rows) {
  const errors=keys.filter(k => !r[k] || counts[k].get(r[k]) !== 1).map(k => `${k}不唯一或缺失`);
  if (!/^\d{11}$/.test(r.tag)) errors.push('标签不是11位数字');
  if (!r.regulator_inner_no) errors.push('监管内部编号为空');
  (errors.length ? blocked : records).push(errors.length ? {...r,errors} : r);
 }
 return {version:1, source_sha256:hash(source), records, blocked};
}
module.exports={buildIndex,day};
