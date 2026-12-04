/**
 * 规则11：按列分组拆分多 sheet
 * 功能：读取输入 xlsx（单 sheet），按指定列（支持单列字符串或多列数组）的值分组，每个分组值成为一个独立 sheet
 *       多列分组时 sheet 名 = 各列值按顺序以 group_join_sep 连接；所有 sheet 共享同一表头（可经 keep_columns 过滤）
 * 输入：09-疑点明细(新)-合并.xlsx（单 sheet 16368 行 48 列）
 * 分组列：规则名称（值如 SD一天内重复收费 等，每个值一个 sheet）
 * 模式：聚合两段式（第一段流式读边分发到 Map<groupName, rows[]> → 第二段遍历 Map 每个 group 建一个 sheet 写出）
 */
const path = require('path');
const fs = require('fs');

// UTF-8 跨 chunk 乱码补丁：ExcelJS 4.4.0 parse-sax 逐 Buffer 调 bufferToString
// 且 TextDecoder.decode 未带 {stream:true}，中文跨 chunk 会变 U+FFFD。
// 须在 require('exceljs') 之前打上（届时 parse-sax 才解构该函数）
const bufferDecode = require('exceljs/lib/utils/browser-buffer-decode');
const textDecoder = new TextDecoder('utf-8');
bufferDecode.bufferToString = c => typeof c === 'string' ? c : textDecoder.decode(c, { stream: true });

const ExcelJS = require('exceljs');

// 配置集中对象
const config = {
    input_file: '20-疑点明细',               // 输入文件名匹配关键字（前缀匹配）
    group_by_header: '规则名称',              // 分组依据列名，支持字符串（单列）或数组（多列组合分组，sheet 名按顺序以"-"连接）
    group_join_sep: '-',                      // 多列分组时 sheet 名的连接符
    output_file: '20-疑点明细-按规则名称分组.xlsx',  // 输出文件名
    empty_group_name: '未分组',               // 分组值为空时的 sheet 名
    sheet_name_max_len: 50,                   // Excel sheet 名最大长度
    keep_columns: [],                         // 手动指定拆分后保留的列名数组；空数组=全保留所有列
    log_every: 10000                          // 进度日志间隔行数
};

/**
 * 单元格值归一化：富文本对象展开为纯字符串，数值/布尔保留原类型
 * （同规则07/08/09，解决 ExcelJS 读取富文本格式不一致问题）
 */
function cellToString(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (v && typeof v === 'object') {
        if (Array.isArray(v.richText)) return v.richText.map(r => (r && r.text != null) ? r.text : '').join('');
        if (v.text != null) return v.text;
        if (v.result != null) return v.result;
    }
    return v;
}

/**
 * 清洗 sheet 名：Excel 限制 31 字符、不能含 \ / ? * [ ] :
 * 清洗后为空则返回 empty_group_name；多值清洗后碰撞则加序号后缀
 * @param {string} raw 原始分组值
 * @param {Set<string>} usedNames 已使用的 sheet 名集合（防碰撞）
 * @returns {string} 合法且唯一的 sheet 名
 */
function sanitizeSheetName(raw, usedNames) {
    let name = String(raw ?? '').replace(/[\\\/?\*\[\]:]/g, '_').trim();
    if (name === '') name = config.empty_group_name;
    // 截断到 31 字符（留 4 位给可能的 "_(nn)" 后缀）
    if (name.length > config.sheet_name_max_len) {
        name = name.slice(0, config.sheet_name_max_len);
    }
    // 唯一性：碰撞则加 "_(2)"、"_(3)"...
    if (!usedNames.has(name)) {
        usedNames.add(name);
        return name;
    }
    const base = name.slice(0, config.sheet_name_max_len - 5); // 留 "_(nn)" 空间
    let seq = 2;
    while (true) {
        const candidate = `${base}_(${seq})`;
        if (!usedNames.has(candidate)) {
            usedNames.add(candidate);
            return candidate;
        }
        seq++;
    }
}

async function writingRules(inputArray, outputNodeTemplate, ctx) {
    // 前缀匹配输入文件
    const inputFile = inputArray.find(file => file.name && file.name.startsWith(config.input_file) && file.normExt === 'xlsx');
    if (!inputFile) throw new Error(`未找到输入文件: ${config.input_file}*.xlsx`);

    console.log(`[输入] ${inputFile.name}.xlsx，按【${config.group_by_header}】列分组拆分多 sheet`);

    const outputDir = outputNodeTemplate.path;
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, config.output_file);
    const inputPath = inputFile.path;
    const stats = await streamGroupSplitXlsx(inputPath, outputPath);

    console.log(`分组完成: 共 ${stats.totalRows} 行，分成 ${stats.groupCount} 个 sheet`);
    stats.sheetBreakdown.forEach(g => {
        console.log(`  【${g.sheet}】 ${g.rows} 行`);
    });
    console.log(`输出文件: ${outputPath}`);

    return [{
        ...outputNodeTemplate,
        fileName: 'result-split',
        normExt: 'json',
        content: JSON.stringify({
            input: `${inputFile.name}.xlsx`,
            groupBy: config.group_by_header,
            output: { file: config.output_file, path: outputPath },
            totalRows: stats.totalRows,
            groupCount: stats.groupCount,
            sheets: stats.sheetBreakdown
        }, null, 2)
    }];
}

/**
 * 聚合两段式：第一段流式读边分发到 Map<groupName, rows[]> → 第二段遍历 Map 每个 group 建一个 sheet 写出
 * 所有 sheet 共享同一表头（取自输入首个 sheet 的表头）
 */
async function streamGroupSplitXlsx(inputPath, outputPath) {
    const stats = { totalRows: 0, groupCount: 0, sheetBreakdown: [] };
    const groups = new Map(); // groupName → rows[]（数组，每行是过滤后的 rowVals）
    let header = null;
    let headerOut = null;         // 输出表头（keep_columns 过滤后）
    let keepIdx = null;           // 保留列的原始索引数组；null=全保留
    let groupIdxs = [];           // 分组列的原始索引数组（兼容单列字符串配置）
    const groupCols = Array.isArray(config.group_by_header) ? config.group_by_header : [config.group_by_header];
    const startTime = Date.now();

    // 第一段：流式读取 + 分发
    await streamReaderXlsx(inputPath, async (data) => {
        const { rowVals, isHeader, sheetName } = data;

        if (isHeader) {
            if (!header) {
                // 只捕获首个 sheet 的表头（所有分组 sheet 共享）
                header = rowVals;
                groupIdxs = groupCols.map(name => rowVals.indexOf(name));
                const missing = groupCols.filter((name, i) => groupIdxs[i] === -1);
                if (missing.length) {
                    throw new Error(`表头缺少分组列【${missing.join('、')}】`);
                }
                // 手动指定保留列：按列名定位输出列；空数组=全保留
                if (config.keep_columns.length > 0) {
                    keepIdx = config.keep_columns
                        .map(name => rowVals.indexOf(name))
                        .filter(i => i !== -1);
                    const missing = config.keep_columns.filter(name => rowVals.indexOf(name) === -1);
                    if (missing.length) {
                        console.warn(`[保留列] 表头中未找到以下列，已跳过: ${missing.join('、')}`);
                    }
                    if (keepIdx.length === 0) {
                        throw new Error(`keep_columns 指定的列均不存在于表头: ${config.keep_columns.join('、')}`);
                    }
                    headerOut = keepIdx.map(i => rowVals[i]);
                }
            }
            return;
        }

        stats.totalRows++;
        // 多列组合分组：各列值按顺序以连接符拼接成 sheet 名；空值列归为 empty_group_name
        const gName = groupIdxs.map(idx => {
            const v = String(rowVals[idx] ?? '').trim();
            return v === '' ? config.empty_group_name : v;
        }).join(config.group_join_sep);

        if (!groups.has(gName)) groups.set(gName, []);
        groups.get(gName).push(keepIdx ? keepIdx.map(i => rowVals[i]) : rowVals);

        // 进度日志
        if (config.log_every > 0 && stats.totalRows % config.log_every === 0) {
            const elapsed = Math.round((Date.now() - startTime) / 1000);
            const speed = elapsed > 0 ? Math.round(stats.totalRows / elapsed) : 0;
            console.log(`进度: ${stats.totalRows}行 | ${speed}行/s | 已分组 ${groups.size}`);
        }
    });

    if (!header) throw new Error('输入文件无数据或无表头');

    // 第二段：写出多 sheet（每个分组一个 sheet）
    const writer = streamWriterXlsx(outputPath);
    const usedNames = new Set();

    // 按 Map 插入序（首次出现顺序）创建 sheet
    for (const [gName, rows] of groups) {
        const sheetName = sanitizeSheetName(gName, usedNames);
        const sheet = writer.getSheet(sheetName);
        // 表头（每个 sheet 都写；keep_columns 过滤后用过滤表头）
        sheet.addRow(headerOut || header).commit();
        // 数据行
        for (const row of rows) {
            sheet.addRow(row).commit();
        }
        stats.sheetBreakdown.push({ group: gName, sheet: sheetName, rows: rows.length });
    }

    await writer.commit();

    stats.groupCount = groups.size;
    return stats;
}

/**
 * 流式读取器：只负责读，通过回调吐出数据，不写文件
 * 使用 async iterator（for await）：天然背压
 */
async function streamReaderXlsx(path, onRead) {
    const WorkbookReader = ExcelJS.stream.xlsx.WorkbookReader;

    const reader = new WorkbookReader(path, {
        readSharedStrings: true,
        readStyles: false,
        readHyperlinks: false
    });

    for await (const worksheetReader of reader) {
        const sheetName = worksheetReader.name;
        let header = null;

        for await (const row of worksheetReader) {
            const rowVals = row.values.slice(1).map(cellToString);

            if (!header) {
                header = rowVals;
                await onRead({ sheetName, rowVals, isHeader: true });
                continue;
            }

            await onRead({ sheetName, rowVals, isHeader: false });
        }
    }
}

function streamWriterXlsx(path) {
    const WorkbookWriter = ExcelJS.stream.xlsx.WorkbookWriter;

    const writer = new WorkbookWriter({
        filename: path,
        useStyles: false,
        useSharedStrings: false
    });

    const sheetMap = new Map();

    return {
        getSheet(sheetName) {
            if (!sheetMap.has(sheetName)) {
                const sheet = writer.addWorksheet(sheetName);
                sheetMap.set(sheetName, sheet);
            }
            return sheetMap.get(sheetName);
        },
        async commit() {
            await writer.commit();
        }
    };
}

module.exports = {
    name: 'xlsx2xlsx',
    version: '1.3.5',
    process: writingRules,
    mode: 'stream',
    description: '应用-流式-1.3.4升级-按列分组拆分sheet（指定保留列，多列分组）',
    //disable: true,//暂不使用
    input: {
        normExt: 'xlsx文件',
        format: '09-疑点明细(新)-合并*.xlsx（单 sheet，含分组列）'
    },
    output: {
        normExt: 'xlsx + json摘要',
        format: '13-疑点明细(新)-按规则名称分组.xlsx（多 sheet，每个分组一个 sheet）'
    },
    rely: {
        'exceljs': '4.4.0'
    }
};
