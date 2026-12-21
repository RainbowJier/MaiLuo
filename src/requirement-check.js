// A deliberately conservative, local check: only compare explicit field rules with
// concrete inputs of acceptance scenarios that explicitly expect success.
const FIELD = '[\\u4e00-\\u9fffA-Za-z][\\u4e00-\\u9fffA-Za-z0-9_]{0,19}?(?:编码|代码|标识|编号)';
const fieldStart = new RegExp(`(?:^|[\\s*|])(${FIELD})(?=[，,:：\\s]|不能|必须|应|建议|只|仅|为)`);

function linesWithOffsets(text) {
  const lines = [];
  const pattern = /[^\r\n]*(?:\r\n|\r|\n|$)/g;
  for (const match of text.matchAll(pattern)) {
    if (!match[0]) break;
    lines.push({ text: match[0].replace(/[\r\n]+$/, ''), start: match.index, number: lines.length + 1 });
  }
  return lines;
}

function ruleFromLine(line, section) {
  const match = fieldStart.exec(line.text);
  if (!match || /(?:例如|示例|例外|不允许使用|禁止使用)/.test(line.text)) return null;
  const text = line.text;
  // Unknown classes and conditional scopes cannot safely become an allow-list.
  if (/(?:中文|汉字|特殊字符|其他字符|其它字符|任意字符|不限制|除外|例外|例如|比如|不允许|禁止|不能使用|不得使用|仅在|仅当|如果|若|当.+时)/.test(text)) return null;
  const classes = /(?:字母|数字|下划线|连字符|横线)/.test(text)
    && /(?:(?:仅|只)(?:允许|能|可|使用)|(?:必须|应|建议)使用|由.+组成)/.test(text);
  const range = /(\d+)\s*(?:至|到|[-~～])\s*(\d+)\s*(?:位|个字符|字符)/.exec(text);
  const max = /(?:最多|不超过|最大长度(?:为|是|[:：])?)\s*(\d+)\s*(?:位|个字符|字符)/.exec(text);
  const min = /(?:至少|不少于|最少|最小长度(?:为|是|[:：])?)\s*(\d+)\s*(?:位|个字符|字符)/.exec(text);
  const startsLetter = /以(?:英文字母|字母)开头/.test(text);
  if (!classes && !range && !max && !min && !startsLetter) return null;
  const lower = /小写字母/.test(text), upper = /大写字母/.test(text);
  const anyLetter = /(?:英文字母|字母)/.test(text) && !lower && !upper;
  return {
    field: match[1], line, section, classes,
    lower: lower || anyLetter, upper: upper || anyLetter,
    digit: /数字/.test(text), underscore: /下划线/.test(text),
    hyphen: /(?:连字符|横线|短横线)/.test(text), startsLetter,
    min: range ? Number(range[1]) : min ? Number(min[1]) : null,
    max: range ? Number(range[2]) : max ? Number(max[1]) : null,
  };
}

function violations(rule, value) {
  const result = [];
  if (rule.min != null && value.length < rule.min) result.push(`少于 ${rule.min} 位`);
  if (rule.max != null && value.length > rule.max) result.push(`超过 ${rule.max} 位`);
  if (rule.startsLetter && !/^[A-Za-z]/.test(value)) result.push('未以字母开头');
  if (rule.classes && [...value].some(char => !(
    (rule.lower && /^[a-z]$/.test(char)) || (rule.upper && /^[A-Z]$/.test(char)) ||
    (rule.digit && /^\d$/.test(char)) || (rule.underscore && char === '_') || (rule.hyphen && char === '-')
  ))) result.push('包含规则未允许的字符');
  return result;
}

function replacementFor(rule, value) {
  let next = value;
  if (rule.classes && rule.underscore && !rule.hyphen) next = next.replace(/-/g, '_');
  if (rule.classes && rule.lower && !rule.upper) next = next.toLowerCase();
  if (rule.classes && rule.upper && !rule.lower) next = next.toUpperCase();
  if (rule.max != null) next = next.slice(0, rule.max);
  return next !== value && !violations(rule, next).length ? next : '';
}

function relaxedRule(rule, value) {
  if (!rule.classes || rule.hyphen || !value.includes('-') || violations({ ...rule, hyphen: true }, value).length) return '';
  if (!/下划线/.test(rule.line.text)) return '';
  return rule.line.text.replace('下划线', '下划线或连字符');
}

export function checkRequirements(document) {
  const text = String(document ?? '');
  const lines = linesWithOffsets(text);
  const rules = [], scenarios = [];
  const headings = [];
  let fence = '', acceptanceLevel = 0, scenario = null;
  for (const line of lines) {
    const trimmed = line.text.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) { if (!fence) fence = fenceMatch[1][0]; else if (fence === fenceMatch[1][0]) fence = ''; continue; }
    if (fence) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      headings.length = level - 1;
      headings[level - 1] = heading[2];
      if (acceptanceLevel && level <= acceptanceLevel) { acceptanceLevel = 0; scenario = null; }
      if (/验收(?:示例|场景|用例)/.test(heading[2])) { acceptanceLevel = level; scenario = null; }
      else if (acceptanceLevel && level > acceptanceLevel) {
        if (scenario && /^(?:输入|前置条件|预期结果|预期|结果|例外|异常|负例|失败(?:场景|示例)?|错误(?:场景|示例)?)\s*[:：]?$/.test(heading[2])) {
          scenario.lines.push({ ...line, text: heading[2] });
        } else {
          scenario = { section: headings.filter(Boolean).join(' / '), lines: [] };
          scenarios.push(scenario);
        }
      }
      continue;
    }
    if (acceptanceLevel) {
      if (!scenario) { scenario = { section: headings.filter(Boolean).join(' / '), lines: [] }; scenarios.push(scenario); }
      scenario.lines.push(line);
    } else {
      const rule = ruleFromLine(line, headings.filter(Boolean).join(' / ') || '文档开头');
      if (rule) rules.push(rule);
    }
  }
  const findings = [];
  for (const scenario of scenarios) {
    let phase = 'input';
    const inputs = [];
    let success = false, failure = false;
    for (const line of scenario.lines) {
      const trimmed = line.text.trim().replace(/^[-*+]\s*/, '');
      if (/^(?:例外|异常|负例|失败(?:场景|示例)?|错误(?:场景|示例)?)\s*[:：]?$/.test(trimmed)) { phase = 'negative'; continue; }
      if (/^(?:预期结果|预期|结果)\s*[:：]?$/.test(trimmed)) { phase = 'result'; continue; }
      if (/^(?:输入|前置条件)\s*[:：]?$/.test(trimmed)) { phase = 'input'; continue; }
      if (phase === 'negative') continue;
      if (phase === 'result') {
        if (/(?:创建|新增|保存|提交|校验|验证|操作|执行|导入|注册|修改|更新)成功|通过校验/.test(trimmed) && !/(?:不|未|无法|不能|失败)/.test(trimmed)) success = true;
        if (/(?:失败|拒绝|阻止|不通过|不可|不能|不允许)/.test(trimmed)) failure = true;
        continue;
      }
      if (/(?:失败|拒绝|阻止|不通过|不允许|不能|无法|未|无效|错误|非法|例外|负例)/.test(trimmed)) continue;
      if (/(?:创建|新增|保存|提交|校验|验证|操作|执行|导入|注册|修改|更新)成功|通过校验/.test(trimmed)) success = true;
      const match = new RegExp(`(${FIELD})\\s*(?:为|是|[:：=])\\s*(\x60[A-Za-z0-9_-]+\x60|“[A-Za-z0-9_-]+”|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+'|[A-Za-z0-9_-]+)(?=$|[\\s，。；;、|])`).exec(line.text);
      if (!match) continue;
      const value = match[2].replace(/^[\x60“"']|[\x60”"']$/g, '');
      const valueOffset = match.index + match[0].lastIndexOf(match[2]) + (match[2] === value ? 0 : 1);
      inputs.push({ field: match[1], value, line, start: line.start + valueOffset, end: line.start + valueOffset + value.length });
    }
    if (!success || failure) continue;
    for (const input of inputs) for (const rule of rules.filter(item => item.field === input.field)) {
      const problems = violations(rule, input.value);
      if (!problems.length) continue;
      const id = JSON.stringify([rule.line.start, rule.line.text, input.start, input.value]);
      findings.push({
        id, field: input.field, value: input.value, problems,
        rule: { text: rule.line.text, section: rule.section, line: rule.line.number, start: rule.line.start, end: rule.line.start + rule.line.text.length },
        example: { text: input.line.text, section: scenario.section, line: input.line.number, start: input.start, end: input.end },
        replacement: replacementFor(rule, input.value), relaxedRule: relaxedRule(rule, input.value),
      });
    }
  }
  return findings;
}

// Reject stale previews; callers must recheck before applying any replacement.
export function applyRequirementFix(document, checkedDocument, finding, target, replacement) {
  if (document !== checkedDocument || !finding || typeof replacement !== 'string' || !replacement.trim()) return null;
  const current = checkRequirements(document).find(item => item.id === finding.id);
  if (!current) return null;
  const range = target === 'rule' ? current.rule : target === 'example' ? current.example : null;
  if (!range || (target === 'rule' && /[\r\n]/.test(replacement)) || (target === 'example' && /[\r\n`]/.test(replacement))) return null;
  return document.slice(0, range.start) + replacement + document.slice(range.end);
}
