/**
 * 简化版：ExcelJS WorkbookReader 流式读取，只输出一个文件
 * 功能：用映射表按【组合键】（config.main_key_headers / config.map_key_headers，多列联合唯一；单列即普通唯一键）
 *       对主文件每行做查找，命中则将映射表取值列（config.map_value_headers，可多列）按序追加到行尾新列
 * 对齐保证（不要错位）：逐行单独查 Map 后追加到该行尾部，行与值一一对应，不做任何跨行移动；
 *                       短行先 padToHeader 补齐到表头长度再追加（ExcelJS 不存储尾部空单元格）
 * 与 01-合并sheet.js、02-唯一结算号.js 同目录（ruleDir 根）串行执行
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
    main_file: '05-齐鲁医院违规明细',                    // 主文件名匹配关键字（前缀匹配，容忍时间戳后缀）
    main_key_headers: ['就诊编号'],           // 主文件组合键列名（多列联合唯一；单列即普通唯一键）
    map_file: '05-第一次自查自纠诊间数据',           // 映射文件名匹配关键字（前缀匹配）
    map_key_headers: ['YLTCDJH'],             // 映射表组合键列名（与主文件组合键一一对应、同序）
    map_value_headers: ['SBJGBH','LOCALSIGN','DYRYLBNAME'],               // 映射表中追加到主文件行尾的取值列（可多列，按序追加）
    output_file: '06-齐鲁医院违规明细-映射社保机构编号.xlsx',      // 输出文件名
    log_every: 10000                             // 进度日志间隔行数
};

// 组合键内部连接符：\u0001（SOH）不会出现在正常单元格文本中，避免键值含分隔符造成碰撞
const KEY_SEP = '\u0001';

/**
 * 构造组合键：按列索引序取值 trim 后用 KEY_SEP 连接
 * @param {any[]} rowVals 当前行值数组
 * @param {number[]} keyIdxList 键列索引数组
 * @returns {{key: string, incomplete: boolean}} incomplete=true 表示任一组成列为空（键不完整）
 */
function buildKey(rowVals, keyIdxList) {
    const parts = keyIdxList.map(idx => String(rowVals[idx] ?? '').trim());
    // 任一组成列为空即视为键不完整（与单键"空键跳过"行为对齐）
    if (parts.some(p => p === '')) return { key: '', incomplete: true };
    return { key: parts.join(KEY_SEP), incomplete: false };
}

async function writingRules(inputArray, outputNodeTemplate, ctx) {
    const mainFile = inputArray.find(file => file.name && file.name.startsWith(config.main_file) && file.normExt === 'xlsx');
    if (!mainFile) throw new Error(`未找到主文件: ${config.main_file}*.xlsx`);
    const mapFile = inputArray.find(file => file.name && file.name.startsWith(config.map_file) && file.normExt === 'xlsx');
    if (!mapFile) throw new Error(`未找到映射文件: ${config.map_file}*.xlsx`);

    console.log(`[主文件] ${mainFile.name}.xlsx，键列【${config.main_key_headers.join('、')}】`);
    console.log(`[映射表] ${mapFile.name}.xlsx，键列【${config.map_key_headers.join('、')}】→ 取值列【${config.map_value_headers.join('、')}】`);

    // 阶段1：全量加载映射表（映射表需先读完才能逐行查找；内存 = Map，与主文件行数无关）
    const mapStats = await loadMapping(mapFile.path);
    console.log(`映射表载入完成: ${mapStats.mapRows} 行，唯一键 ${mapStats.map.size} 个（重复键 ${mapStats.dupKeys} 首次出现优先，空键 ${mapStats.emptyKeys} 跳过）`);

    const outputDir = outputNodeTemplate.path // 临时目录绝对路径
    // 引擎只在写返回的 json 节点时才 createHostDir，规则自写 xlsx 前须确保目录存在，否则 ENOENT
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, config.output_file);
    const stats = await streamMapXlsx(mainFile.path, outputPath, mapStats.map);

    console.log(`映射完成: 主文件共 ${stats.totalRows} 行，命中追加 ${stats.matchedRows} 行，未命中留空 ${stats.unmatchedRows} 行（空键 ${stats.emptyKeyRows}，行尾截断补齐 ${stats.paddedRows} 行）`);
    console.log(`输出文件: ${outputPath}`);

    return [{
        ...outputNodeTemplate,
        fileName: 'result-map', // 与 01(result.json)、02(result-unique.json) 区分，避免串行执行时互相覆盖
        normExt: 'json',
        content: JSON.stringify({
            main: `${mainFile.name}.xlsx`,
            map: `${mapFile.name}.xlsx`,
            keyColumns: { main: config.main_key_headers, map: config.map_key_headers },
            valueColumns: config.map_value_headers,
            mapTable: { rows: mapStats.mapRows, uniqueKeys: mapStats.map.size, dupKeys: mapStats.dupKeys, emptyKeys: mapStats.emptyKeys },
            totalRows: stats.totalRows,
            matchedRows: stats.matchedRows,
            unmatchedRows: stats.unmatchedRows,
            emptyKeyRows: stats.emptyKeyRows,
            paddedRows: stats.paddedRows,
            sheets: Object.entries(stats.sheetRows).map(([name, s]) => ({ sheet: name, rows: s.rows, matched: s.matched })),
            output: { file: config.output_file, path: outputPath, rows: stats.totalRows }
        }, null, 2)
    }];
}

/**
 * 全量加载映射表（只读第一个 sheet）为 Map：组合键（多列 trim 后 \u0001 连接）→ 值数组
 * 重复键：首次出现优先（保留先到值，计入 dupKeys 统计）；任一键列为空视为键不完整跳过
 * @param {string} mapPath 映射文件路径
 * @returns {Promise<{map:Map, mapRows:number, dupKeys:number, emptyKeys:number}>}
 */
async function loadMapping(mapPath) {
    const map = new Map(); // key → 值数组（与 config.map_value_headers 同序）
    const stats = { map, mapRows: 0, dupKeys: 0, emptyKeys: 0 };
    let sheetIndex = 0;
    let keyIdxList = null;
    let valIdxList = null;

    await streamReaderXlsx(mapPath, async (data) => {
        const { sheetName, rowVals, isHeader } = data;
        if (isHeader) {
            sheetIndex++;
            if (sheetIndex !== 1) return; // 只用第一个 sheet
            keyIdxList = config.map_key_headers.map(h => {
                const idx = rowVals.indexOf(h);
                if (idx === -1) {
                    throw new Error(`映射表【${sheetName}】缺少键列表头【${h}】`);
                }
                return idx;
            });
            valIdxList = config.map_value_headers.map(h => {
                const idx = rowVals.indexOf(h);
                if (idx === -1) {
                    throw new Error(`映射表【${sheetName}】缺少取值列表头【${h}】`);
                }
                return idx;
            });
            return;
        }
        if (sheetIndex !== 1) return; // 后续 sheet 跳过

        stats.mapRows++;
        const { key, incomplete } = buildKey(rowVals, keyIdxList);
        if (incomplete) {
            stats.emptyKeys++; // 任一组成键列为空，整行视为键不完整
            return;
        }
        if (map.has(key)) {
            stats.dupKeys++;
            return; // 首次出现优先
        }
        // 值保留原始类型（如住院号为数值），字符串才 trim
        map.set(key, valIdxList.map(idx => {
            const v = rowVals[idx];
            return typeof v === 'string' ? v.trim() : v;
        }));
    });

    if (stats.mapRows === 0) throw new Error(`映射表【${mapPath}】第一个 sheet 无数据行`);
    return stats;
}

/**
 * 流式处理主文件：保持原 sheet 结构，每行行尾按序追加映射取值列，逐行查找保证不错位
 * @param {string} inputPath 主文件路径
 * @param {string} outputPath 输出文件路径
 * @param {Map} map 映射 Map：键 → 值数组
 * @returns {Promise<{totalRows:number, matchedRows:number, unmatchedRows:number, emptyKeyRows:number, sheetRows:object}>}
 */
async function streamMapXlsx(inputPath, outputPath, map) {
    const stats = { totalRows: 0, matchedRows: 0, unmatchedRows: 0, emptyKeyRows: 0, paddedRows: 0, sheetRows: {} };
    const sheetStats = new Map(); // sheetName -> { rows, matched }
    let mainKeyIdxList = null; // 主文件组合键列索引数组（每个 sheet 表头解析后更新）
    let headerLen = 0;   // 本 sheet 表头列数（数据行补齐基准）

    // 行尾补齐：ExcelJS 流式读取不存储【尾部空单元格】，若某行最后几列为空，
    // rowVals 长度会小于表头列数；直接 concat 追加值会把映射值放到错误列位。
    // 故先补空串到表头长度，保证追加列始终对齐到表头列下。
    const padToHeader = (rowVals) => {
        if (rowVals.length < headerLen) {
            stats.paddedRows++; // 行尾空单元格被 ExcelJS 截断的短行，补齐后写入
            return rowVals.concat(Array(headerLen - rowVals.length).fill(''));
        }
        return rowVals;
    };

    // 业务处理钩子：写出同结构 sheet，行尾追加映射值
    const onHandle = async (data, writer) => {
        const { sheetName, rowVals, isHeader } = data;
        const sheet = writer.getSheet(sheetName); // 保持原 sheet 名与结构

        if (isHeader) {
            mainKeyIdxList = config.main_key_headers.map(h => {
                const idx = rowVals.indexOf(h);
                if (idx === -1) {
                    throw new Error(`【${sheetName}】缺少表头【${h}】`);
                }
                return idx;
            });
            // 防止追加列与原表头重名造成列语义混乱
            for (const h of config.map_value_headers) {
                if (rowVals.includes(h)) {
                    throw new Error(`【${sheetName}】已存在同名列【${h}】，追加列将造成列重复`);
                }
            }
            headerLen = rowVals.length; // 记录表头列数，供数据行补齐
            sheetStats.set(sheetName, { rows: 0, matched: 0 });
            sheet.addRow(rowVals.concat(config.map_value_headers)).commit(); // 表头行尾追加取值列名
            return;
        }

        const s = sheetStats.get(sheetName);
        stats.totalRows++;
        s.rows++;

        // 逐行查映射：键不完整（任一组成列为空）→ 全部留空；未命中 → 全部留空；命中 → 按序追加映射值
        const { key, incomplete } = buildKey(rowVals, mainKeyIdxList);
        if (incomplete) {
            stats.emptyKeyRows++;
            sheet.addRow(padToHeader(rowVals).concat(config.map_value_headers.map(() => ''))).commit();
        } else {
            const hit = map.get(key);
            if (hit === undefined) {
                stats.unmatchedRows++;
                sheet.addRow(padToHeader(rowVals).concat(config.map_value_headers.map(() => ''))).commit();
            } else {
                stats.matchedRows++;
                s.matched++;
                sheet.addRow(padToHeader(rowVals).concat(hit)).commit();
            }
        }
    };

    const writer = streamWriterXlsx(outputPath);
    // for await 迭代天然背压：上一行未写完，下一行不解析，无需手工串行队列
    await streamReaderXlsx(inputPath, async (data) => {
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
            // map后 → ["内科", "", "已审核"]
            const rowVals = row.values.slice(1).map(v => v ?? '');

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
    name: 'mapSettleNo',
    version: '1.0.0',
    process: writingRules,
    mode: 'stream', // 主文件流式读写，映射表全量载入 Map，禁止引擎全量读入主文件
    description: '应用-流式-主文件与追加表映射匹配列+追加列',
    //disable: true,
    input: {
        normExt: 'xlsx文件 ×2',
        format: '00-疑点明细*.xlsx（主文件）+ 01-结算号与住院号映射*.xlsx（映射表）'
    },
    output: {
        normExt: 'xlsx + json摘要',
        format: '疑点明细-映射住院号.xlsx（原结构 + 行尾追加住院号列）'
    },
    rely: {
        'exceljs': '4.4.0'
    }
};
