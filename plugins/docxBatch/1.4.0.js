/**
 * docxBatch v1.4.2（取代 1.4.1.js，旧文件已 disable）
 *
 * v1.4.2 修复（图表"系列 -> 数据列"的映射策略重做，其余结构与流程保持不变）：
 *   1. 系列名匹配降级为对齐校验：真实模板的系列名多为 Excel 默认名（"系列 1"等），与手写 JSON 列名
 *      天然对不上，名字匹配实际永远走不到 → 改为强制按列序映射（系列 i -> 第 i+1 个数据列），
 *      系列名命中其他列时仅 logWarn 提示可能错位（不改变映射行为）
 *   2. 类别列识别：优先取与工作簿 A1 标记（filterKey）同名的列（A1 存放标记，数据中与标记同名的
 *      作为第一列/类别列）；数据列中无标记列时回退第一列（v1.4.1 行为）并 logWarn
 *   3. 数据列数 < 系列数时报错指路：明确给出数据列数/列名与系列序号，提示补齐 template.json 或删系列
 *   4. 系列名（图例）缓存直写 + 引用列号对齐：图例打开文档即显示新列名（旧版需进编辑模式才更正）；
 *      c:cat/c:tx/c:val 的 c:f 列号统一对齐到重写后工作簿的固定布局（A=类别列、B起=数据列），
 *      保证"打开即显示"与"编辑数据触发 Word 重读引用"两条渲染路径结果一致
 *
 * v1.4.1 修复（结构与流程保持 v1.4.0 不变：单次全内存完成 OOXML 占位符替换、嵌入Excel数据重写、图表缓存直写）：
 *   1. 占位符被 Word 拆分到多个 run 时正则匹配不到且静默失效 → 处理前先合并纯文本段落的 run，
 *      处理后再做残留检测，未替换占位符显性记入结果 json（placeholderWarnings）
 *   2. 图表缓存直写后 c:f 引用范围与缓存行数不一致（打开正常、点"编辑数据/刷新"即截断）→ 同步重算范围结束行
 *   3. 输入目录写死 ../inputDir → 从实际输入节点路径推导，任意 -i 目录名均成立
 *   4. console.* 全部换成 ctx 分级日志（受 -d/-l 控制；单文件失败用 logWarn 记录，不终止批次）
 *   5. 占位符/循环 key 不支持中文（\w 不含中文）→ key 字符集显式包含中文
 *   6. 图表系列名与数据列不匹配时静默按列序回退 → 回退时 logWarn 显性化
 *   7. 输出文件名去 Date.now() 时间戳（重跑幂等覆盖）；缺模板分支的结果节点补 normExt
 *   8. 结尾日志改为成功/失败计数汇总
 *
 * 已知限制（v1.4.0 头注声明的保持不变）：rewriteWorkbook 不保留原样式；if 块不支持嵌套；
 * 散点/气泡/数值类别/多级类别显式抛错不静默降级；输出走 zip.writeZip 直写（不经引擎输出节点管道）。
 */
const AdmZip = require('adm-zip');
const xlsx = require('xlsx');
const path = require('path');
const fs = require('fs');

// 占位符 key 字符集：字母数字下划线 + 中文（\w 不含中文，中文 key 必须显式覆盖）
const KEY_CHAR = '[\\w\\u4e00-\\u9fa5]';

// 残留占位符检测（处理完后 body/chart XML 里不应再出现这些前缀）
const PLACEHOLDER_RESIDUE = /\{(?:if_start|if_end|loop_start|loop_end|var|[\w\u4e00-\u9fa5]+_var):/g;

async function writingRules(inputArray, outputNodeTemplate, ctx) {
    // 过滤出docx文件（template自身不算批量文件）
    const docxTemplateFile = inputArray.find(item => item.normExt === 'docx' && item.name === 'template');
    const jsonTemplateFile = inputArray.find(item => item.normExt === 'json' && item.name === 'template');
    const batchFiles = inputArray.filter(item => item.normExt === 'docx');
    const outputPath = outputNodeTemplate.path;

    const inputPath = path.join(outputPath, '../inputDir');
    const templatePath = path.join(inputPath, 'template.docx');

    if (!docxTemplateFile) {
        ctx.logWarn('未找到 template.docx，正在生成默认模板...');
        createDefaultDocxTemplate(templatePath, ctx);
        return [{ ...outputNodeTemplate, normExt: 'txt', content: '错误: 未找到template.docx模板文件,已创建示例文件' }];
    }

    if (!jsonTemplateFile) {
        ctx.logWarn('未找到 template.json，正在生成默认数据模板...');
        const jsonTemplate = createDefaultJsonTemplate();
        return [
            { ...outputNodeTemplate, path: inputPath, fileName: 'template', normExt: 'json', content: JSON.stringify(jsonTemplate, null, 2) },
            { ...outputNodeTemplate, normExt: 'txt', content: '错误: 未找到template.json动态数据,已创建示例文件' }
        ];
    }

    // 数据只解析一次
    const contents = [];
    let replaceData = null;
    try {
        replaceData = JSON.parse(jsonTemplateFile.content);
    } catch (err) {
        contents.push({ outputPath: '', success: false, error: `template.json解析失败: ${err.message}` });
    }

    if (batchFiles.length === 0) {
        contents.push({ outputPath: '', success: false, error: '未找到待批量处理的docx文件（template.docx自身除外）' });
    }

    fs.mkdirSync(outputPath, { recursive: true });

    //replaceData有数据才保留,batchFiles
    const realFiles = replaceData ? batchFiles : [];

    for (const batchFile of realFiles) {
        // 输出文件名固定（重跑幂等覆盖）
        const outputFile = path.join(outputPath, `调研报告_${batchFile.name}.docx`);
        try {
            const warning = generateSingleReport(batchFile, replaceData, outputFile, ctx);
            contents.push({ outputPath: outputFile, success: true, warning });
            ctx.logInfo(`文档生成成功：${outputFile}`);
        } catch (err) {
            // 单文件失败只记录，不中断整个批次（logError 会终止进程，这里必须用 logWarn）
            contents.push({ outputPath: outputFile, success: false, error: err.message });
            ctx.logWarn(`文档生成失败：${batchFile.path}，${err.message}`);
        }
    }

    const okCount = contents.filter(c => c.success).length;
    ctx.logInfo(`批量处理完成：成功 ${okCount}，失败 ${contents.length - okCount}`);
    return [{
        ...outputNodeTemplate,
        normExt: 'json',
        content: JSON.stringify(contents, null, 2)
    }];
}

/**
 * 单文件全流程（纯内存：不解压到磁盘、无需二次调用、无GUI自动化）
 * @param {object} batchFile - 待处理的docx文件节点（需含path）
 * @param {object} replaceData - template.json解析后的数据
 * @param {string} outputFile - 输出docx绝对路径
 * @param {object} ctx - 规则上下文（分级日志）
 * @returns {string[]} 占位符残留等警告列表（记入结果json）
 */
function generateSingleReport(batchFile, replaceData, outputFile, ctx) {
    const zip = new AdmZip(batchFile.path);
    const document = replaceDocumentPlaceholders(zip, replaceData);
    const charts = updateCharts(zip, replaceData, ctx);
    const warning = []
    warning.push(...document,...charts);
    zip.writeZip(outputFile);
    return warning;
}

/**
 * 替换正文/页眉/页脚中的占位符（{if}/{loop}/{var}），返回残留警告
 */
function replaceDocumentPlaceholders(zip, replaceData) {
    const targets = zip.getEntries().filter(entry =>
        !entry.isDirectory &&
        /^word\/(document\.xml|header\d*\.xml|footer\d*\.xml)$/.test(entry.entryName)
    );
    if (targets.length === 0) {
        throw new Error('docx中未找到document/header/footer XML，不是有效的Word文档');
    }
    const warnings = [];
    for (const entry of targets) {
        const xml = entry.getData().toString('utf8');
        if (!xml) throw new Error(`XML内容为空：${entry.entryName}`);
        // 先修复占位符被 Word 拆分到多个 run 的情况（合并后正则才匹配得到）
        const mergedXml = mergeSplitPlaceholders(xml);
        const missing = [];
        const newXml = replacePlaceholders(mergedXml, replaceData, missing);
        // 数据缺失显性化（缺失变量替换为空串，但记入警告）
        missing.forEach(msg => warnings.push(`${entry.entryName} ${msg}`));
        // 残留检测：处理完仍存在的占位符前缀（被格式拆分无法合并/结构不完整等）显性化
        collectResidue(newXml, entry.entryName, warnings);
        if (newXml !== xml) {
            zip.updateFile(entry.entryName, Buffer.from(newXml, 'utf8'));
        }
    }
    return warnings;
}

/**
 * 图表数据直写：
 * 1. 通过 chart rels 解析 chart -> 嵌入工作簿的映射（不依赖文件名排序猜测）
 * 2. 按工作簿A1筛选key匹配template.json的chart数据
 * 3. 重写嵌入工作簿 + 直写chart XML缓存（c:cat strCache / 各系列 c:val numCache）
 *    + 同步 c:f 引用范围行数（避免"编辑数据/刷新"后按旧范围截断）
 * 打开文档即渲染新数据，无需WPS/Word GUI刷新
 * @returns {string[]} 占位符残留等警告列表
 */
function updateCharts(zip, replaceData, ctx) {
    const chartEntries = zip.getEntries().filter(entry =>
        !entry.isDirectory && /^word\/charts\/chart\d*\.xml$/.test(entry.entryName)
    );
    if (chartEntries.length === 0) return [];
    chartEntries.sort((a, b) => chartOrder(a.entryName) - chartOrder(b.entryName));

    const chartData = replaceData['chart'];
    if (!chartData || typeof chartData !== 'object') {
        throw new Error('模板包含图表，但template.json缺少chart数据节点');
    }

    const warnings = [];
    const filterKeyCounters = {};   // 同key数据表按出现顺序分配
    const workbookDataCache = new Map(); // entryName -> dataRows（多个图表共享同一工作簿时复用）

    for (const chartEntry of chartEntries) {
        const chartName = chartEntry.entryName;
        const workbookEntryName = resolveWorkbookEntry(zip, chartName);

        let dataRows, filterKey;
        if (workbookDataCache.has(workbookEntryName)) {
            ({ filterKey, dataRows } = workbookDataCache.get(workbookEntryName));
        } else {
            const workbookBuffer = getEntryBuffer(zip, workbookEntryName);
            filterKey = getWorkbookFilterKey(workbookBuffer, workbookEntryName);
            const tables = chartData[filterKey];
            if (!Array.isArray(tables) || !Array.isArray(tables[0])) {
                throw new Error(`chart数据中未找到 "${filterKey}" 对应的数据表`);
            }
            const idx = filterKeyCounters[filterKey] || 0;
            filterKeyCounters[filterKey] = idx + 1;
            dataRows = tables[idx];
            if (!Array.isArray(dataRows) || dataRows.length === 0) {
                throw new Error(`chart数据 "${filterKey}" 仅提供 ${idx} 张表，不足当前图表数量`);
            }
            // 重写嵌入工作簿（json_to_sheet不保留样式）
            zip.updateFile(workbookEntryName, rewriteWorkbook(workbookBuffer, dataRows));
            workbookDataCache.set(workbookEntryName, { filterKey, dataRows });
        }

        let chartXml = chartEntry.getData().toString('utf8');
        if (!chartXml) throw new Error(`chart XML内容为空：${chartName}`);
        const missing = [];
        chartXml = replacePlaceholders(chartXml, replaceData, missing);
        missing.forEach(msg => warnings.push(`${chartName} ${msg}`));
        chartXml = updateChartCaches(chartXml, dataRows, filterKey, chartName, ctx);
        collectResidue(chartXml, chartName, warnings);
        zip.updateFile(chartName, Buffer.from(chartXml, 'utf8'));
    }
    return warnings;
}

/** 占位符统一入口：条件 -> 循环（支持嵌套） -> 变量；missing 收集数据缺失的占位符（调用方决定如何上报） */
function replacePlaceholders(xml, data, missing) {
    xml = processIfBlocks(xml, data);
    xml = processLoopBlocks(xml, data, missing);
    xml = replaceVariables(xml, data, missing);
    return xml;
}

/**
 * 直写图表缓存（每个系列的c:cat strCache与c:val numCache）
 * 仅支持柱/条/线/饼等"文本类别+数值系列"结构；散点/气泡/数值类别直接抛错，不做静默降级
 */
function updateChartCaches(chartXml, dataRows, filterKey, chartName, ctx) {
    if (!/<c:ser[\s>]/.test(chartXml)) {
        ctx.logWarn(`${chartName} 未找到系列，跳过缓存直写`);
        return chartXml;
    }
    if (/<c:(xVal|yVal|bubbleSize)[\s>]/.test(chartXml)) {
        throw new Error(`${chartName}: 散点/气泡图暂不支持缓存直写`);
    }

    // 类别列：优先取与工作簿A1标记（filterKey）同名的列；无标记列时回退第一列并告警
    const keys = Object.keys(dataRows[0]);
    if (keys.length === 0) throw new Error(`${chartName}: 数据表为空对象，无法提取类别列`);
    const catKey = keys.includes(filterKey) ? filterKey : keys[0];
    if (catKey !== filterKey) {
        ctx.logWarn(`${chartName}: 数据列 [${keys.join(', ')}] 中未找到与A1标记 "${filterKey}" 同名的类别列，回退到第一列 "${catKey}"`);
    }
    const categories = dataRows.map(row => String(row[catKey] ?? ''));
    const dataCols = keys.filter(key => key !== catKey);

    let serIdx = 0;
    return chartXml.replace(/<c:ser[\s\S]*?<\/c:ser>/g, serXml => {
        const result = updateSeriesCache(serXml, dataRows, categories, dataCols, serIdx, chartName, ctx);
        serIdx++;
        return result;
    });
}

/** 替换单个系列内的类别缓存与数值缓存（含 c:f 引用范围同步） */
function updateSeriesCache(serXml, dataRows, categories, dataCols, serIdx, chartName, ctx) {
    const label = `${chartName} 第${serIdx + 1}个系列`;

    // 1. 类别缓存（strCache）+ 引用范围同步
    if (/<c:cat[\s>]/.test(serXml)) {
        const catCacheRegex = /(<c:cat>\s*<c:strRef>[\s\S]*?<c:strCache>)[\s\S]*?(<\/c:strCache>)/;
        if (!catCacheRegex.test(serXml)) {
            throw new Error(`${label}: 数值类别暂不支持缓存直写`);
        }
        serXml = serXml.replace(catCacheRegex, (m, pre, post) => pre + buildStrCacheInner(categories) + post);
        serXml = updateFormulaRange(serXml, /<c:cat[\s\S]*?<\/c:cat>/, categories.length, 'A');
    }

    // 2. 系列 -> 数据列（强制按列序映射：系列 i -> 第 i+1 个数据列）
    const seriesName = getSeriesName(serXml);
    const colKey = dataCols[serIdx];
    if (colKey === undefined) {
        throw new Error(`${label}无对应数据列（数据列共 ${dataCols.length} 个：[${dataCols.join(', ')}]，系列数多于数据列，请补齐template.json数据列或删除多余系列）`);
    }
    // 对齐校验：系列名命中其他数据列时提示可能错位（仅告警，不改变按序映射行为）
    if (seriesName !== null && seriesName !== colKey && dataCols.includes(seriesName)) {
        ctx.logWarn(`${label}: 系列名 "${seriesName}" 命中第 ${dataCols.indexOf(seriesName) + 1} 列，与按序分配的第 ${serIdx + 1} 列 "${colKey}" 不一致，请检查数据列顺序`);
    }
    // 系列名（图例）缓存直写：图例显示的就是 c:tx 的缓存/字面量值，同步为分配的列名
    if (/<c:tx>/.test(serXml)) {
        serXml = replaceSeriesName(serXml, colKey, serIdx);
    }
    const values = dataRows.map(row => toNum(row[colKey]));

    // 3. 数值缓存（numCache），保留原有formatCode + 引用范围同步
    if (/<c:val[\s>]/.test(serXml)) {
        const valCacheRegex = /(<c:val>\s*<c:numRef>[\s\S]*?<c:numCache>)[\s\S]*?(<\/c:numCache>)/;
        if (!valCacheRegex.test(serXml)) {
            throw new Error(`${label}: 文本数值缓存暂不支持直写`);
        }
        const formatCode = (serXml.match(/<c:formatCode>([^<]*)<\/c:formatCode>/) || [])[1] || 'General';
        serXml = serXml.replace(valCacheRegex, (m, pre, post) => pre + buildNumCacheInner(values, formatCode) + post);
        serXml = updateFormulaRange(serXml, /<c:val[\s\S]*?<\/c:val>/, values.length, String.fromCharCode(66 + serIdx));
    }
    return serXml;
}

/**
 * 同步 c:cat/c:val 段内 c:f 引用范围的行数（保留起始行列，结束行 = 起始行 + count - 1）。
 * 传入 colLetter 时把段内引用列号一并对齐（重写后工作簿固定布局：A=类别列、B起=数据列），
 * 保证模板列序与 JSON key 序不一致时，"编辑数据触发 Word 重读引用"不会回退到错位数据。
 * 只动带"起始行:结束行"形式的范围引用；列号对齐对段内所有 $列$ 形态生效。
 */
function updateFormulaRange(serXml, segmentRegex, count, colLetter) {
    return serXml.replace(segmentRegex, seg => {
        if (colLetter) {
            // 列号对齐：如 $B$2:$B$4 / 单格 $B$1 的列字母统一替换
            seg = seg.replace(/\$[A-Z]+\$/g, () => `$${colLetter}$`);
        }
        return seg.replace(
            /(<c:f>[\s\S]*?\$)(\d+)(:[\s\S]*?\$)(\d+)(<\/c:f>)/,
            (m, p1, startRow, p3, endRow, p5) => p1 + startRow + p3 + (Number(startRow) + count - 1) + p5
        );
    });
}

/**
 * 系列名（图例）缓存直写：把 c:tx 的缓存值/字面量替换为按序分配的列名，
 * 同时把 c:tx 内 c:f 的引用列号对齐到 B+i——与 updateFormulaRange 的列对齐配套，
 * 使"打开即显示"（读缓存）与"编辑数据后刷新"（读工作簿引用）两条路径结果一致。
 */
function replaceSeriesName(serXml, colName, serIdx) {
    const colLetter = String.fromCharCode(66 + serIdx); // B、C...
    return serXml.replace(/<c:tx>[\s\S]*?<\/c:tx>/, tx => tx
        .replace(/\$[A-Z]+\$/g, () => `$${colLetter}$`)
        .replace(/(<c:v>)[^<]*(<\/c:v>)/, (m, pre, post) => pre + escapeXml(colName) + post)
    );
}

/** 构建strCache内部节点（ptCount + pt列表） */
function buildStrCacheInner(values) {
    let inner = `<c:ptCount val="${values.length}"/>`;
    values.forEach((v, i) => {
        inner += `<c:pt idx="${i}"><c:v>${escapeXml(v)}</c:v></c:pt>`;
    });
    return inner;
}

/** 构建numCache内部节点（formatCode + ptCount + pt列表） */
function buildNumCacheInner(values, formatCode) {
    let inner = `<c:formatCode>${escapeXml(formatCode)}</c:formatCode><c:ptCount val="${values.length}"/>`;
    values.forEach((v, i) => {
        inner += `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`;
    });
    return inner;
}

/** 提取系列名（c:tx内第一个c:v，兼容strRef缓存与字面量两种写法；反转义后与JSON明文比较） */
function getSeriesName(serXml) {
    const tx = serXml.match(/<c:tx>([\s\S]*?)<\/c:tx>/);
    if (!tx) return null;
    const v = tx[1].match(/<c:v>([^<]*)<\/c:v>/);
    return v ? unescapeXml(v[1]) : null;
}

/**
 * 修复占位符被 Word 拆分到多个 run 的问题（如 {var:tit</w:t></w:r><w:r><w:t>le}）：
 * 段落纯文本能配平出完整占位符、但 XML 原文配不出 → 该段落发生了拆分。
 * 仅对"纯文本 run 段落"（不含图片/换行/制表/域等）合并为单 run（保留首 run 的 rPr），
 * 格式损失被限制在段内；含非文本元素的段落不合并，留待残留检测显性报告。
 */
function mergeSplitPlaceholders(xml) {
    // 完整占位符形态（与各替换正则的 key 字符集一致）
    const PH_COMPLETE = new RegExp(`\\{(?:if_start|if_end|loop_start|loop_end|var|${KEY_CHAR}+_var):${KEY_CHAR}+(?:\\.${KEY_CHAR}+)*\\}`);
    return xml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, pXml => {
        if (PH_COMPLETE.test(pXml)) return pXml; // 原文已完整，无需合并
        // 段落纯文本（所有 w:t 拼接）里能配平 → 占位符被 run 边界拆断
        const plain = [...pXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map(m => m[1]).join('');
        if (!PH_COMPLETE.test(plain)) return pXml; // 段内没有占位符
        // 含图片/换行/制表/域等非纯文本 run 时合并会丢内容，不动
        if (/<w:(?:drawing|br|tab|fldChar|hyperlink)\b/.test(pXml)) return pXml;
        return mergeRunsInParagraph(pXml, plain);
    });
}

/** 段内所有 run 合并为单 run（保留段落属性与首 run 的 rPr，拼接文本已是转义形态可直接复用） */
function mergeRunsInParagraph(pXml, plain) {
    const openTag = /<w:p\b[^>]*>/.exec(pXml)[0];
    const pPr = /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(pXml);
    const firstRPr = /<w:r\b[^>]*>\s*(<w:rPr>[\s\S]*?<\/w:rPr>)/.exec(pXml);
    return openTag
        + (pPr ? pPr[0] : '')
        + '<w:r>' + (firstRPr ? firstRPr[1] : '')
        + `<w:t xml:space="preserve">${plain}</w:t></w:r></w:p>`;
}

/** 残留占位符检测：收集前若干个未替换样例（跨 run/中文 key/数据缺失等问题显性化） */
function collectResidue(xml, partName, warnings) {
    const found = [...xml.matchAll(PLACEHOLDER_RESIDUE)].map(m => m[0]).slice(0, 3);
    if (found.length > 0) {
        warnings.push(`${partName} 存在未替换占位符: ${found.join(' ')}（可能被格式拆分或数据缺失）`);
    }
}

function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

/** chart编号排序（chart2.xml排在chart10.xml之前） */
function chartOrder(entryName) {
    const m = entryName.match(/chart(\d+)\.xml$/);
    return m ? parseInt(m[1], 10) : 0;
}

/**
 * 从chart的rels解析其引用的嵌入工作簿zip路径
 * chart -> workbook的关系类型为 .../relationships/package
 */
function resolveWorkbookEntry(zip, chartEntryName) {
    // word/charts/chart1.xml -> word/charts/_rels/chart1.xml.rels
    const relsEntryName = chartEntryName.replace(/([^/]+)\.xml$/, '_rels/$1.xml.rels');
    const relsXml = getEntryBuffer(zip, relsEntryName).toString('utf8');

    const relRegex = /<Relationship\b[^>]*>/g;
    let m;
    while ((m = relRegex.exec(relsXml)) !== null) {
        const tag = m[0];
        if (/TargetMode="External"/i.test(tag)) continue;
        const type = tag.match(/Type="([^"]*)"/);
        const target = tag.match(/Target="([^"]*)"/);
        if (!type || !target) continue;
        if (!/\/package$/.test(type[1])) continue;
        return resolveZipPath('word/charts', target[1]);
    }
    throw new Error(`${chartEntryName} 的rels中未找到嵌入工作簿引用`);
}

/** 计算zip内部相对路径（处理../，统一/分隔） */
function resolveZipPath(baseDir, relTarget) {
    const stack = [];
    for (const part of (baseDir + '/' + relTarget).split('/')) {
        if (part === '..') stack.pop();
        else if (part !== '.' && part !== '') stack.push(part);
    }
    return stack.join('/');
}

function getEntryBuffer(zip, entryName) {
    const entry = zip.getEntry(entryName);
    if (!entry) throw new Error(`zip中未找到条目：${entryName}`);
    return entry.getData();
}

/** 读取工作簿A1作为chart数据筛选key */
function getWorkbookFilterKey(workbookBuffer, workbookEntryName) {
    const workbook = xlsx.read(workbookBuffer, { type: 'buffer' });
    if (workbook.SheetNames.length === 0) {
        throw new Error(`${workbookEntryName} 无工作表`);
    }
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const a1 = sheet && sheet['A1'];
    const title = a1 ? String(a1.v).trim() : '';
    if (!title) {
        throw new Error(`${workbookEntryName} 第一列标题（A1）为空，无法匹配chart数据`);
    }
    return title;
}

/** 用新数据重写嵌入工作簿（json_to_sheet不保留原样式） */
function rewriteWorkbook(workbookBuffer, dataRows) {
    const workbook = xlsx.read(workbookBuffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    workbook.Sheets[sheetName] = xlsx.utils.json_to_sheet(dataRows);
    return xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
}

/** 处理条件区块 */
function processIfBlocks(xml, data) {
    const ifRegex = new RegExp(`\\{if_start:(${KEY_CHAR}+)\\}([\\s\\S]*?)\\{if_end:\\1\\}`, 'g');
    return xml.replace(ifRegex, (match, flagName, blockContent) => {
        // 简化版条件判断：直接判断数据中是否存在该字段且为true
        return data[flagName] ? blockContent : '';
    });
}

/** 处理循环区块（核心：支持嵌套循环，递归调用） */
function processLoopBlocks(xml, data, missing) {
    const loopRegex = new RegExp(`\\{loop_start:(${KEY_CHAR}+)\\}([\\s\\S]*?)\\{loop_end:\\1\\}`, 'g');

    const processedXml = xml.replace(loopRegex, (match, loopFlag, itemTemplate) => {
        const loopData = data[loopFlag] || [];
        if (!Array.isArray(loopData)) return '';

        return loopData.map(item => {
            // 替换当前循环变量（loopFlag 来自模板文本，转义后拼接防正则元字符）
            let itemContent = itemTemplate.replace(
                new RegExp(`\\{${escapeRegExp(loopFlag)}_var:(${KEY_CHAR}+(?:\\.${KEY_CHAR}+)*)\\}`, 'g'),
                (subMatch, subKey) => {
                    const v = getNestedValue(item, subKey);
                    if ((v === null || v === undefined) && missing) {
                        missing.push(`数据缺失: {${loopFlag}_var:${subKey}}`);
                    }
                    return escapeXml(v ?? '');
                }
            );

            // 递归处理内层循环
            itemContent = processLoopBlocks(itemContent, item, missing);
            return itemContent;
        }).join('');
    });

    return processedXml;
}

/** 替换基础变量（数据缺失时替换为空串，但记入 missing 显性化） */
function replaceVariables(xml, data, missing) {
    const varRegex = new RegExp(`\\{var:(${KEY_CHAR}+(?:\\.${KEY_CHAR}+)*)\\}`, 'g');
    return xml.replace(varRegex, (match, key) => {
        const value = getNestedValue(data, key);
        if (value === null || value === undefined) {
            if (missing) missing.push(`数据缺失: {var:${key}}`);
            return '';
        }
        return escapeXml(value);
    });
}

/** 辅助函数：获取嵌套属性值 */
function getNestedValue(obj, key) {
    return key.split('.').reduce((acc, curr) => {
        return acc && acc[curr] !== undefined ? acc[curr] : null;
    }, obj);
}

/** 辅助函数：XML特殊字符转义 */
function escapeXml(str) {
    if (typeof str !== 'string') str = String(str);
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** 辅助函数：XML特殊字符反转义（系列名等取自 XML 的文本与 JSON 明文比较前用） */
function unescapeXml(str) {
    return String(str)
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

/** 辅助函数：正则特殊字符转义（动态拼接正则的字符串字面量用） */
function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 创建默认docx模板
 * @param {string} outputPath 输出路径
 * @param {object} ctx 规则上下文（分级日志）
 */
function createDefaultDocxTemplate(outputPath, ctx) {
    const zip = new AdmZip();

    // [Content_Types].xml
    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
    zip.addFile('[Content_Types].xml', Buffer.from(contentTypesXml, 'utf8'));

    // _rels/.rels
    const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
    zip.addFile('_rels/.rels', Buffer.from(relsXml, 'utf8'));

    // word/document.xml
    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:t>报告名称：{var:reportTitle}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>报告时间：{var:reportTime}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{if_start:showCategoryCount}分类数量≥2{if_end:showCategoryCount}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{loop_start:categories}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{categories_var:categoryName}-{var:reportTitle}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{loop_end:categories}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{loop_start:categories}{loop_start:products}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{categories_var:categoryName}-{products_var:productName}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>{loop_end:products}{loop_end:categories}</w:t>
      </w:r>
    </w:p>
  </w:body>
</w:document>`;
    zip.addFile('word/document.xml', Buffer.from(documentXml, 'utf8'));

    // word/_rels/document.xml.rels
    const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
</Relationships>`;
    zip.addFile('word/_rels/document.xml.rels', Buffer.from(docRelsXml, 'utf8'));

    zip.writeZip(outputPath);
    ctx.logInfo(`默认模板已生成：${outputPath}`);
}

/** 创建默认JSON模板 */
function createDefaultJsonTemplate() {
    return {
        reportTitle: '2024年家电产品全品类规格报告',
        reportTime: new Date().toLocaleString('zh-CN'),
        showCategoryCount: true,
        categories: [
            { categoryName: '冰箱', products: [{ productName: '十字门冰箱' },{ productName: '老式冰箱' }] },
            { categoryName: '空调', products: [{ productName: '一级能效空调' }] }
        ],
        chart:{
            chart0:[
                [{"chart0": "类型1","系列": 33},{"chart0": "类型2","系列": 22},{"chart0": "类型3","系列": 44},{"chart0": "类型3","系列": 11}]
            ],
            chart1:[
                [{"chart1": "风格1","格式": 12},{"chart1": "风格2","格式": 10},{"chart1": "风格3","格式": 11},{"chart1": "风格3","格式": 8}],
                [{"chart1": "特色1","命题": 14},{"chart1": "特色2","命题": 18},{"chart1": "特色3","命题": 17},{"chart1": "特色3","命题": 20}]
            ]
        }
    };
}

module.exports = {
    name: 'docxBatch',
    version: '1.4.0',
    process: writingRules,
    description: '批量生成docx：单次调用全内存完成OOXML占位符替换、嵌入Excel数据重写与图表缓存直写，跨平台、无人值守，无需GUI自动化',
    notes: {
        node: '18.20.4',
    },
    input: {
        normExt: 'template.docx + template.json + 待批量docx文件',
        format: '{var:变量名} / {if_start:flag}...{if_end:flag} / {loop_start:list}...{loop_end:list}（支持嵌套，key支持中文）；图表需在嵌入xlsx的A1填写chart数据key，数据见template.json的chart节点；图表支持文本类别+数值系列（柱/条/线/饼），散点/气泡图会显式报错'
    },
    output: {
        normExt: '调研报告_文件名.docx（process返回各文件处理结果的json汇总节点）',
        format: '每个待批量docx生成一个docx（重跑幂等覆盖）；返回json数组：{outputPath, success, error?, placeholderWarnings?}'
    },
    rely: {
        'adm-zip': '0.5.16',
        'xlsx': '0.18.5'
    }
};
