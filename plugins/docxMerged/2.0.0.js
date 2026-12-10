/**
 * docx合并 规则：多个 docx 内容依次完全合并为单个文档
 *
 * 本插件符合 rule-process-plugin 框架约定：
 *   - 导出 module.exports = { name, version, process: writingRules, description, notes, input, output, rely }
 *   - writingRules(inputArray, outputNodeTemplate, ctx) 过滤输入 docx，以第一份为基准文档，
 *     后续文档的 w:body 内容（去除文档级 sectPr）依次追加，文档之间插入分页符，单次产出合并后的 Word 文件
 *
 * 合并原理（docx = zip + OOXML，逐层去冲突）：
 *   - body 拼接：追加源文档 body 内部 XML（去掉文档级 sectPr，沿用基准文档的页面设置）
 *   - rId 重映射：源 body 里引用的 r:embed/r:id/r:link，按源 document.xml.rels 找到目标
 *     （图片等内部部件复制到 word/merge{序号}/ 下并挂新 rId；外部超链接直接挂新 rId）
 *   - numbering 重映射：源文档的 w:numId/w:abstractNumId 重新分配全局唯一 id 后并入基准 numbering.xml，
 *     避免两份文档同 numId 导致列表续接错乱
 *   - styles 补齐：基准 styles.xml 缺失的 w:style 按 styleId 追加（已有同名 id 以基准为准）
 *   - [Content_Types].xml 补 Default/Override，保证新部件与 numbering 部件合法
 *
 * 已知局限（Word 同类"插入文件"也有）：源文档的页眉页脚/主题/复杂部件（图表等含自身 rels 的部件）不合并；
 * 深层部件引用会在日志 WARN 提示。同模板同风格的文档合并效果最好。
 */
const path = require('path');
const AdmZip = require('adm-zip');

// 文档之间插入的分页符段落
const PAGE_BREAK_P = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';

// 媒体扩展名 → Content Types 的 Default 类型（缺省回退 application/octet-stream）
const CT_DEFAULT_TYPES = {
    'png': 'image/png', 'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'gif': 'image/gif',
    'bmp': 'image/bmp', 'tif': 'image/tiff', 'tiff': 'image/tiff',
    'emf': 'image/x-emf', 'wmf': 'image/x-wmf', 'webp': 'image/webp', 'svg': 'image/svg+xml'
};
const REL_IMAGE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
const REL_HYPERLINK = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
const CT_NUMBERING = 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml';

// ---------- OOXML 基础工具 ----------

// 提取 document.xml 的 w:body 内部 XML
function extractBodyInner(docXml) {
    const m = docXml.match(/<w:body>([\s\S]*)<\/w:body>/);
    if (!m) throw new Error('word/document.xml 缺少 w:body');
    return m[1];
}

// 剥掉 body 末尾的文档级 sectPr（w:pPr 内的段落级 sectPr 保留，不影响）
function stripTrailingSectPr(bodyInner) {
    const s = bodyInner.replace(/\s+$/, '');
    const selfClose = /<w:sectPr(?:\s[^>]*)?\/>$/.exec(s);
    if (selfClose) return s.slice(0, selfClose.index);
    if (s.endsWith('</w:sectPr>')) {
        const open = s.lastIndexOf('<w:sectPr', s.length - '</w:sectPr>'.length);
        if (open > -1) return s.slice(0, open);
    }
    return bodyInner;
}

// 解析 rels XML → Map<rId, {type, target, mode}>
function parseRels(relsXml) {
    const map = new Map();
    for (const tag of relsXml.match(/<Relationship\b[^>]*\/?>/g) || []) {
        const id = / Id="([^"]+)"/.exec(tag);
        const type = / Type="([^"]+)"/.exec(tag);
        const target = / Target="([^"]+)"/.exec(tag);
        if (id && type && target) map.set(id[1], { type: type[1], target: target[1], mode: (/ TargetMode="([^"]+)"/.exec(tag) || [])[1] });
    }
    return map;
}

// rels 里已用的最大 rId 数字
function maxRIdNum(relsXml) {
    let max = 0;
    for (const m of relsXml.matchAll(/ Id="rId(\d+)"/g)) max = Math.max(max, Number(m[1]));
    return max;
}

// rels 的 Target 相对 word/ 解析为 zip 内部件路径
function targetToEntry(target) {
    if (target.startsWith('/')) return target.slice(1);
    return path.posix.normalize(path.posix.join('word', target));
}

// ---------- 合并核心 ----------

/**
 * 把 srcZip（一份源 docx）的 body 内容合并进 baseZip（基准 docx），返回可直接拼接的 body XML
 * @param {AdmZip} baseZip 基准文档（就地修改其 document.xml/rels/styles/numbering/Content_Types）
 * @param {AdmZip} srcZip 源文档（只读）
 * @param {number} docIdx 源文档序号（从 1 起，用于新部件命名隔离）
 * @param {Object} ctx 规则上下文（仅用 logWarn）
 */
function mergeOne(baseZip, srcZip, docIdx, ctx) {
    const srcDocXml = srcZip.readAsText('word/document.xml');
    const srcRelsMap = parseRels(srcZip.readAsText('word/_rels/document.xml.rels'));

    let bodyInner = stripTrailingSectPr(extractBodyInner(srcDocXml));

    // --- 1. rId 重映射：复制内部部件 / 外链直接挂关系 ---
    const baseRelsEntry = 'word/_rels/document.xml.rels';
    let baseRelsXml = baseZip.readAsText(baseRelsEntry);
    let nextRid = maxRIdNum(baseRelsXml) + 1;
    let ctXml = baseZip.readAsText('[Content_Types].xml');
    const ridMap = new Map(); // 旧 rId -> 新 rId

    for (const [oldRid, rel] of srcRelsMap) {
        // 只处理 body 实际引用到的 rId（r:embed / r:id / r:link 三种属性形态）
        if (!new RegExp(`r:(?:embed|id|link)="${oldRid}"`).test(bodyInner)) continue;

        let newRid = 'rId' + (nextRid++);
        if (rel.mode === 'External' || rel.type === REL_HYPERLINK) {
            // 外部超链接：直接加同目标的外部关系
            baseRelsXml = appendRel(baseRelsXml, newRid, rel.type, rel.target, 'External');
        } else {
            // 内部部件：复制源部件到 word/merge{docIdx}/ 下（图表等深层部件不递归，见头注局限）
            const srcEntry = targetToEntry(rel.target);
            const data = srcZip.readFile(srcEntry);
            if (data === null) {
                ctx.logWarn(`[docx合并] 源文档部件缺失，引用保留原样可能需修复: ${srcEntry}`);
                continue;
            }
            const newEntry = srcEntry.startsWith('word/') ? `word/merge${docIdx}/${srcEntry.slice(5)}` : `merge${docIdx}/${srcEntry}`;
            baseZip.addFile(newEntry, data);
            // 新 Target 相对 word/
            baseRelsXml = appendRel(baseRelsXml, newRid, rel.type, newEntry.startsWith('word/') ? newEntry.slice(5) : newEntry);
            // Content Types 补 Default（部件是二进制媒体时；xml 部件走 Override 的场景极少，octet-stream 兜底）
            if (!/\.xml$/i.test(newEntry)) ctXml = ensureCtDefault(ctXml, path.posix.extname(newEntry).slice(1).toLowerCase());
        }
        ridMap.set(oldRid, newRid);
    }
    bodyInner = bodyInner.replace(/(r:(?:embed|id|link)=")(rId\d+)(?=")/g, (m, p1, rid) => ridMap.has(rid) ? p1 + ridMap.get(rid) : m);
    baseZip.updateFile(baseRelsEntry, Buffer.from(baseRelsXml, 'utf8'));

    // --- 2. numbering 重映射：重新分配全局唯一 numId/abstractNumId ---
    const numResult = mergeNumbering(baseZip, srcZip, bodyInner, docIdx);
    bodyInner = numResult.bodyInner;
    if (numResult.ctXml) ctXml = numResult.ctXml;

    // --- 3. styles 补齐：基准缺失的 w:style 按 styleId 追加 ---
    mergeStyles(baseZip, srcZip, ctx);

    // Content Types 落盘（可能已补 Default/numbering Override）
    baseZip.updateFile('[Content_Types].xml', Buffer.from(ctXml, 'utf8'));
    return bodyInner;
}

// 在 rels 末尾追加一条 Relationship
function appendRel(relsXml, rid, type, target, mode) {
    const tag = `<Relationship Id="${rid}" Type="${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`;
    return relsXml.replace('</Relationships>', tag + '</Relationships>');
}

// Content Types 缺该扩展名的 Default 时补上
function ensureCtDefault(ctXml, ext) {
    if (!ext || new RegExp(`Extension="${ext}"`, 'i').test(ctXml)) return ctXml;
    const type = CT_DEFAULT_TYPES[ext] || 'application/octet-stream';
    return ctXml.replace('</Types>', `<Default Extension="${ext}" ContentType="${type}"/></Types>`);
}

// Content Types 补 numbering 部件的 Override
function ensureCtNumbering(ctXml) {
    if (new RegExp('PartName="/word/numbering.xml"', 'i').test(ctXml)) return ctXml;
    return ctXml.replace('</Types>', `<Override PartName="/word/numbering.xml" ContentType="${CT_NUMBERING}"/></Types>`);
}

/**
 * 合并源文档 numbering.xml：abstractNum/num 的 id 全部重分配，返回 { bodyInner, ctXml }
 * 并入位置遵守 schema 顺序：abstractNum 追加到最后一个 abstractNum 之后，num 追加到根末尾
 */
function mergeNumbering(baseZip, srcZip, bodyInner, docIdx) {
    let srcNumXml = srcZip.readAsText('word/numbering.xml');
    if (!srcNumXml) return { bodyInner, ctXml: null };

    // 基准 numbering：不存在则建空文档（连带 Content Types Override）
    let ctXml = null;
    let baseNumXml = baseZip.readAsText('word/numbering.xml');
    if (!baseNumXml) {
        baseNumXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            + '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:numbering>';
        ctXml = ensureCtNumbering(baseZip.readAsText('[Content_Types].xml'));
    }

    // 已占用 id → 各自下一个可用值
    let nextAbs = 1, nextNum = 1;
    for (const m of baseNumXml.matchAll(/w:abstractNumId="(\d+)"/g)) nextAbs = Math.max(nextAbs, Number(m[1]) + 1);
    for (const m of baseNumXml.matchAll(/w:numId="(\d+)"/g)) nextNum = Math.max(nextNum, Number(m[1]) + 1);

    // 源 abstractNum / num 元素收集
    const srcAbs = new Map(); // abstractNumId -> 元素 XML
    for (const m of srcNumXml.matchAll(/<w:abstractNum w:abstractNumId="(\d+)"[\s\S]*?<\/w:abstractNum>/g)) srcAbs.set(m[1], m[0]);
    const srcNums = [...srcNumXml.matchAll(/<w:num w:numId="(\d+)"[\s\S]*?<\/w:num>/g)].map(m => ({ numId: m[1], xml: m[0] }));

    const absRemap = new Map(); // 源 abstractNumId -> 新 id
    const numRemap = new Map(); // 源 numId -> 新 numId
    const absParts = [], numParts = [];

    for (const num of srcNums) {
        const newNumId = nextNum++;
        numRemap.set(num.numId, newNumId);
        let xml = num.xml;
        // w:num 内引用 abstractNumId：连带复制该 abstractNum（带新 id）
        const absRef = /<w:abstractNumId w:val="(\d+)"/.exec(xml);
        if (absRef && !absRemap.has(absRef[1]) && srcAbs.has(absRef[1])) {
            const newAbsId = nextAbs++;
            absRemap.set(absRef[1], newAbsId);
            absParts.push(srcAbs.get(absRef[1]).replace(`w:abstractNumId="${absRef[1]}"`, `w:abstractNumId="${newAbsId}"`));
        }
        if (absRef && absRemap.has(absRef[1])) {
            xml = xml.replace(`<w:abstractNumId w:val="${absRef[1]}"`, `<w:abstractNumId w:val="${absRemap.get(absRef[1])}"`);
        }
        numParts.push(xml.replace(`w:numId="${num.numId}"`, `w:numId="${newNumId}"`));
    }

    if (numParts.length > 0) {
        // abstractNum 插到最后一个 abstractNum 之后（schema 顺序：abstractNum* → num*）
        let xml = baseNumXml;
        const absXml = absParts.join('');
        if (absXml) {
            const lastAbsEnd = xml.lastIndexOf('</w:abstractNum>');
            if (lastAbsEnd > -1) {
                xml = xml.slice(0, lastAbsEnd + '</w:abstractNum>'.length) + absXml + xml.slice(lastAbsEnd + '</w:abstractNum>'.length);
            } else {
                const rootOpen = /<w:numbering\b[^>]*>/.exec(xml);
                xml = xml.slice(0, rootOpen.index + rootOpen[0].length) + absXml + xml.slice(rootOpen.index + rootOpen[0].length);
            }
        }
        xml = xml.replace('</w:numbering>', numParts.join('') + '</w:numbering>');
        baseZip.updateFile('word/numbering.xml', Buffer.from(xml, 'utf8'));
    }

    // body 里的 w:numId 引用重映射（未用到的列表不动）
    bodyInner = bodyInner.replace(/(<w:numId w:val=")(\d+)(?=")/g, (m, p1, numId) => numRemap.has(numId) ? p1 + numRemap.get(numId) : m);
    return { bodyInner, ctXml };
}

// 基准 styles.xml 缺失的 w:style 按 styleId 追加（同名 id 以基准为准）
function mergeStyles(baseZip, srcZip, ctx) {
    const baseStylesEntry = 'word/styles.xml';
    let baseStylesXml = baseZip.readAsText(baseStylesEntry);
    const srcStylesXml = srcZip.readAsText('word/styles.xml');
    if (!baseStylesXml || !srcStylesXml) {
        ctx.logWarn('[docx合并] 某侧缺少 styles.xml，样式按基准文档现状保留');
        return;
    }

    const baseIds = new Set([...baseStylesXml.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"/g)].map(m => m[1]));
    const missing = [...srcStylesXml.matchAll(/<w:style\b[^>]*>[\s\S]*?<\/w:style>/g)]
        .filter(m => {
            const id = /w:styleId="([^"]+)"/.exec(m[0]);
            return id && !baseIds.has(id[1]);
        })
        .map(m => m[0]);

    if (missing.length > 0) {
        baseStylesXml = baseStylesXml.replace('</w:styles>', missing.join('') + '</w:styles>');
        baseZip.updateFile(baseStylesEntry, Buffer.from(baseStylesXml, 'utf8'));
        ctx.logDebug(`[docx合并] 补齐 ${missing.length} 个缺失样式`);
    }
}

// ---------- 规则入口 ----------

async function* writingRules(inputArray, outputNodeTemplate, ctx) {
    // 1. 过滤 docx（content 为 Buffer：docx 在引擎 buffer 编码白名单）
    const docxNodes = inputArray.filter(n => n.normExt === 'docx');
    if (docxNodes.length === 0) {
        ctx.logWarn('没有可处理的 .docx 输入文件');
        return;
    }

    // 2. 第一份为基准文档，后续 body 依次并入（每份之间分页）
    const baseZip = new AdmZip(docxNodes[0].content);
    for (let i = 1; i < docxNodes.length; i++) {
        ctx.logInfo(`[docx合并] 并入: ${docxNodes[i].base}`);
        const bodyInner = mergeOne(baseZip, new AdmZip(docxNodes[i].content), i, ctx);
        // 拼到基准 body 末尾（文档级 sectPr 之前）
        const baseDocXml = baseZip.readAsText('word/document.xml');
        const baseBody = extractBodyInner(baseDocXml);
        const sectXml = baseBody.slice(stripTrailingSectPr(baseBody).length); // 基准自身的 sectPr 原样保留
        const mergedBody = stripTrailingSectPr(baseBody) + PAGE_BREAK_P + bodyInner + sectXml;
        baseZip.updateFile('word/document.xml', Buffer.from(baseDocXml.replace(/<w:body>[\s\S]*<\/w:body>/, () => `<w:body>${mergedBody}</w:body>`), 'utf8'));
    }

    // 3. 单次产出合并 docx（zip Buffer，满足输出节点 content 契约）
    ctx.logInfo(`[docx合并] 共合并 ${docxNodes.length} 份文档`);
    yield [{
        ...outputNodeTemplate,
        fileName: '文档合并',
        normExt: 'docx',
        content: baseZip.toBuffer(),
    }];
}

module.exports = {
    name: 'docxMerged',
    version: '2.0.0',
    process: writingRules,
    description: '多个 docx 内容依次完全合并为单个 docx：body 拼接 + 图片/超链接 rId 重映射 + 列表编号重分配 + 样式补齐，文档间分页',
    notes: '单文件实现；页眉页脚/主题/深层部件（图表）不合并，同模板文档效果最好',
    input: {
        normExt: 'docx'
    },
    output: {
        normExt: 'docx',
        format: '所有输入 docx 依次合并后的单个 Word 文档'
    },
    rely: {
        'adm-zip': '0.5.16'
    }
};
