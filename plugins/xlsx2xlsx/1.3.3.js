/**
 * 简化版：ExcelJS WorkbookReader 流式读取，只输出一个文件
 * 功能：将输入 xlsx 的所有 sheet（表头一致）纵向合并为单个 sheet，输出一个合并后的 excel
 * 数据来源（规则名称列值与 sheet 名一致，合并后行溯源信息天然保留）：
 *   00-疑点明细_省直2026上半年大数据筛查_20261127101056.xlsx，8 个 sheet，44 列同表头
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
    input_file: '08-疑点明细',          // 输入文件名匹配关键字（前缀匹配，容忍时间戳后缀）
    output_file: '09-疑点明细(新)-合并.xlsx',   // 输出文件名
    output_sheet: '合并结果',            // 合并后唯一的 sheet 名
    log_every: 10000,                    // 进度日志间隔行数
    keep_sheet_column: true,             // 是否保留 sheet 名称作为独立一列（追加在最后）
    sheet_column_name: '数据来源',       // sheet 名称列的表头名（keep_sheet_column 为 true 时生效）
    append_mode: true                    // 追加模式：true=后续 sheet 多出的列追加到末尾形成独立列，缺失列留空；
                                         //              false=列必须与首 sheet 完全一致，否则报错拒绝合并
};

/**
 * 比较两个表头数组，返回逐列差异列表
 * @param {Array} first 首个 sheet 表头
 * @param {Array} current 当前 sheet 表头
 * @returns {Array<{index:number, first:string, current:string}>} 差异项列表
 */
function diffHeaders(first, current) {
    const max = Math.max(first.length, current.length);
    const diff = [];
    for (let i = 0; i < max; i++) {
        const f = first[i] ?? '';
        const c = current[i] ?? '';
        if (String(f) !== String(c)) {
            diff.push({ index: i, first: f, current: c });
        }
    }
    return diff;
}

/**
 * 单元格值归一化：把 ExcelJS 读出的富文本对象展开成纯字符串
 * 解决同一份 xlsx 内不同 sheet 表头存储格式不一致的问题
 * （首 sheet 表头是富文本 {richText:[{text:"违规描述"}]}，后续 sheet 是纯字符串 "违规描述"，
 *   字面文本相同但数据结构不同，导致 JSON.stringify 比较判为不等、合并被拒）
 * 规则：
 *   - null/undefined → ''
 *   - string → 原样返回
 *   - number/boolean → 原样返回（保留类型，避免数值列变文本，下游统计/排序失真）
 *   - {richText:[{text},...]} → 拼接所有 text
 *   - {text:...} → text
 *   - {result:...} → 公式计算结果
 *   - 其他对象 → 原样返回（保守，不破坏未知格式）
 * @param {*} v ExcelJS 读出的单元格原始值
 * @returns {string|number|boolean} 归一化后的值
 */
function cellToString(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (v && typeof v === 'object') {
        if (Array.isArray(v.richText)) {
            return v.richText.map(r => (r && r.text != null) ? r.text : '').join('');
        }
        if (v.text != null) return v.text;
        if (v.result != null) return v.result; // 公式单元格取计算结果
    }
    return v;
}



async function writingRules(inputArray, outputNodeTemplate, ctx) {
    // 前缀匹配（参考案例为全等匹配；本输入文件名带时间戳后缀，前缀更稳）
    const inputFile = inputArray.find(file => file.name && file.name.startsWith(config.input_file) && file.normExt === 'xlsx');
    if (!inputFile) throw new Error(`未找到输入文件: ${config.input_file}*.xlsx`);

    console.log(`[输入] ${inputFile.name}.xlsx，将所有 sheet 纵向合并为单 sheet【${config.output_sheet}】`);

    const outputDir = outputNodeTemplate.path // 临时目录绝对路径
    // 引擎只在写返回的 json 节点时才 createHostDir，规则自写 xlsx 前须确保目录存在，否则 ENOENT
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, config.output_file);
    const inputPath = inputFile.path;
    const stats = await streamMergeXlsx(inputPath, outputPath);

    console.log(`合并完成: ${stats.sheetCount} 个 sheet → 1 个 sheet，共 ${stats.totalRows} 行数据`);
    console.log(`输出文件: ${outputPath}`);

    return [{
        ...outputNodeTemplate,
        fileName: 'result',
        normExt: 'json',
        content: JSON.stringify({
            input: `${inputFile.name}.xlsx`,
            sheetCount: stats.sheetCount,
            sheets: Object.entries(stats.sheetRows).map(([name, rows]) => ({ sheet: name, rows })),
            totalRows: stats.totalRows,
            output: { file: config.output_file, path: outputPath, rows: stats.totalRows }
        }, null, 2)
    }];
}

async function streamMergeXlsx(inputPath, outputPath) {
    const stats = { sheetCount: 0, totalRows: 0, sheetRows: {} };
    const sheetStats = new Map(); // sheetName -> 行数
    const sheetMaps = new Map();  // sheetName -> 列映射（sheet 列索引 -> 合并表头索引）
    let mergedHeader = null;      // 合并表头（append_mode 下为首 sheet 表头 + 各 sheet 新增列）
    let headerWritten = false;    // 输出表头是否已写出（追加模式下延迟到第二遍首个表头行）

    // ── 追加模式预处理：第一遍流式读取，只收集各 sheet 表头，构建合并表头 ──
    // 流式写入器无法回头修改已写出的表头行，而追加模式下后续 sheet 可能带来新列，
    // 因此先扫一遍表头确定最终合并表头，再第二遍写数据（仍为流式，不占内存）
    if (config.append_mode) {
        await streamReaderXlsx(inputPath, async (data) => {
            if (!data.isHeader) return; // 预扫描只关心表头
            const rowVals = data.rowVals;
            if (!mergedHeader) {
                mergedHeader = rowVals.slice();
                return;
            }
            rowVals.forEach((name, i) => {
                // 已存在同名列（按名字对齐）或空表头则跳过，否则追加为新列
                if (!name) return;
                if (mergedHeader.indexOf(name) === -1) mergedHeader.push(name);
            });
        });
    }

    // sheet 列映射：把该 sheet 的每列定位到合并表头中的位置
    const buildMap = (rowVals) => {
        const map = [];
        rowVals.forEach((name, i) => {
            if (!name) { map.push(-1); return; } // 空表头列丢弃
            const idx = mergedHeader.indexOf(name);
            map.push(idx === -1 ? -1 : idx); // 非追加模式下不会走到 -1 分支
        });
        return map;
    };

    // 业务处理钩子：所有行写入同一输出 sheet
    const onHandle = async (data, writer) => {
        const { sheetName, rowVals, isHeader } = data;
        const sheet = writer.getSheet(config.output_sheet); // 恒定单 sheet，纵向追加

        if (isHeader) {
            if (config.append_mode) {
                // 追加模式：合并表头已在预扫描阶段确定，随首个 sheet 的表头行写出一次
                if (!headerWritten) {
                    headerWritten = true;
                    sheet.addRow(config.keep_sheet_column ? mergedHeader.concat(config.sheet_column_name) : mergedHeader).commit();
                }
                if (!sheetMaps.has(sheetName)) sheetMaps.set(sheetName, buildMap(rowVals));
                return;
            }
            if (!mergedHeader) {
                // 非追加模式：首个表头写入一次
                mergedHeader = rowVals;
                sheet.addRow(config.keep_sheet_column ? rowVals.concat(config.sheet_column_name) : rowVals).commit();
            } else if (!config.append_mode && JSON.stringify(rowVals) !== JSON.stringify(mergedHeader)) {
                // 非追加模式：后续表头须与首个一致，否则列语义错位，拒绝合并
                // 抛错前打印具体差异：列数、每处不一致的索引和首/当前列名
                const diff = diffHeaders(mergedHeader, rowVals);
                console.error(`[表头差异] sheet【${sheetName}】与首 sheet 不一致：`);
                console.error(`  首sheet列数: ${mergedHeader.length}，当前sheet列数: ${rowVals.length}，差异列数: ${diff.length}`);
                const show = diff.slice(0, 50); // 差异多时只打前 50 处，避免日志爆炸
                show.forEach(d => {
                    console.error(`  [列${d.index}] 首: ${JSON.stringify(d.first)} | 当前: ${JSON.stringify(d.current)}`);
                });
                if (diff.length > show.length) {
                    console.error(`  ... 其余 ${diff.length - show.length} 处差异省略`);
                }
                throw new Error(`【${sheetName}】表头与首 sheet 不一致，无法合并（差异 ${diff.length} 处，详见日志）`);
            }
            // 追加模式下表头已在预扫描阶段确定并随首个数据 sheet 写出，此处仅记录映射
            if (!sheetMaps.has(sheetName)) sheetMaps.set(sheetName, buildMap(rowVals));
            return;
        }

        // 数据行：按列映射重排进合并表头宽度，缺失列留空
        let out;
        if (config.append_mode) {
            out = new Array(mergedHeader.length).fill('');
            (sheetMaps.get(sheetName) || buildMap(data.rowObj ? Object.keys(data.rowObj) : rowVals)).forEach((dst, src) => {
                if (dst >= 0) out[dst] = rowVals[src];
            });
        } else {
            out = rowVals;
        }
        if (config.keep_sheet_column) out = out.concat(sheetName);
        stats.totalRows++;
        sheetStats.set(sheetName, (sheetStats.get(sheetName) || 0) + 1);
        sheet.addRow(out).commit();
    };

    const writer = streamWriterXlsx(outputPath);
    // for await 迭代天然背压：上一行未写完，下一行不解析，无需手工串行队列
    await streamReaderXlsx(inputPath, async (data) => {
        // 逐 sheet 计数（sheet 数以实际吐出表头的为准）
        if (data.isHeader) {
            stats.sheetCount++;
            sheetStats.set(data.sheetName, 0);
        }
        await onHandle(data, writer);
    });
    await writer.commit();

    stats.sheetRows = Object.fromEntries(sheetStats);
    return stats;
}


/**
 * 打印进度日志
 * @param {object} totalRows
 * @param {number} startTime 开始时间戳 Date.now()
 * @param {number} logEvery 间隔行数
 */
function log(totalRows, startTime, logEvery) {
    if (logEvery <= 0) return;
    if (totalRows % logEvery !== 0) return;

    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    const speed = elapsedSec > 0 ? Math.round(totalRows / elapsedSec) : 0;
    console.log(`进度: ${totalRows}行 | ${speed}行/s`);
}

/**
 * 流式读取器：只负责读，通过回调吐出数据，不写文件
 * 使用 async iterator（for await）：每次迭代真正 await，
 * 写入慢时自动暂停解析（背压），替代事件回调（事件回调返回的 promise 会被丢弃，无背压保证）
 * 普通行附带 rowObj = {表头字段:值}
 * @param {string} path
 * @param {Function} onRead 回调：async (data) => {}
 * data: { sheetName:string, rowVals:any[], isHeader:boolean }
 * @returns {Promise<{totalRows:number}>}
 */
async function streamReaderXlsx(path, onRead) {
    // 流式读取器
    const WorkbookReader = ExcelJS.stream.xlsx.WorkbookReader

    const startTime = Date.now();  // 记录开始时间，用于计算速度

    // 初始化流式读取器
    const reader = new WorkbookReader(path, {
        readSharedStrings: true,    // 读取共享字符串（标准xlsx内部格式）
        readStyles: false,          // 不读取样式，提速
        readHyperlinks: false       // 不读取超链接，提速
    });

    let totalRows = 0;

    // 逐个 sheet 迭代（每次 await，天然背压）
    for await (const worksheetReader of reader) {
        const sheetName = worksheetReader.name;
        let header = null;

        // sheet 内逐行迭代（每次 await，天然背压）
        for await (const row of worksheetReader) {
            // row.values[0] 永远是null，是ExcelJS内部占位，slice切掉
            // row.values = [null, "内科", null, "已审核"]
            // slice(1) → ["内科", null, "已审核"]
            // map cellToString → ["内科", "", "已审核"]
            //   富文本对象 {richText:[{text:"违规描述"}]} 会被展开为 "违规描述"，
            //   数值/布尔保留原类型不转字符串，避免下游统计失真
            const rowVals = row.values.slice(1).map(cellToString);

            // 首次行：表头
            if (!header) {
                header = rowVals;
                await onRead({ sheetName, rowVals, rowObj: null, isHeader: true });
                continue;
            }

            // 组装对象：key=表头，value=当前单元格
            const rowObj = {};
            for (let i = 0; i < header.length; i++) {
                const fieldName = header[i];
                // 防止空表头覆盖、重复表头覆盖
                if (fieldName) {
                    rowObj[fieldName] = rowVals[i];
                }
            }

            totalRows++;
            await onRead({ sheetName, rowVals, rowObj, isHeader: false });

            log(totalRows, startTime, config.log_every);
        }
    }

    return { totalRows };
}

function streamWriterXlsx(path) {
    // 流式写入器
    const WorkbookWriter = ExcelJS.stream.xlsx.WorkbookWriter

    // 创建流式写出实例，不缓存到内存
    const writer = new WorkbookWriter({
        filename: path,       // 输出文件路径
        useStyles: false,           // 不保留单元格样式，提速减体积
        useSharedStrings: false     // 关闭共享字符串表，简化写入逻辑
    });

    const sheetMap = new Map();

    return {
        /** 用到的时候再创建sheet，加入 map 缓存 */
        getSheet(sheetName) {
            if (!sheetMap.has(sheetName)) {
                // 不存在才新建，懒加载
                const sheet = writer.addWorksheet(sheetName);
                sheetMap.set(sheetName, sheet);
            }
            return sheetMap.get(sheetName);
        },
        /** 最终提交写入（必须调用） */
        async commit() {
            // 完成写入、关闭文件
            await writer.commit();
        }
    };
}

module.exports = {
    name: 'mergeSheets',
    version: '1.3.4',
    process: writingRules,
    mode: 'stream', // 流式合并，禁止引擎全量读入内存
    description: '应用-流式-1.3.2升级-合并一个表的所有sheet列（列追加/sheet追加）',
    //disable: true,//暂不使用
    input: {
        normExt: 'xlsx文件',
        format: '00-疑点明细*.xlsx（多sheet、表头一致）'
    },
    output: {
        normExt: 'xlsx + json摘要',
        format: '疑点明细-合并.xlsx'
    },
    rely: {
        'exceljs': '4.4.0'
    }
};
