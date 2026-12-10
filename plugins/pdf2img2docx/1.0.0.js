/**
 * pdf2docx 规则：发票 PDF 合并到单个 Word（单文件实现，无插件依赖）
 *
 * 本插件符合 rule-process-plugin 框架约定：
 *   - 导出 module.exports = { name, version, process: writingRules, description, notes, input, output, rely }
 *   - writingRules(inputArray, outputNodeTemplate, ctx) 过滤输入 PDF，逐页渲染 PNG，
 *     按 100% 物理尺寸插入 docx，单次产出合并后的 Word 文件
 *
 * 渲染实现：pdfjs-dist（解析 PDF）+ @napi-rs/canvas（离屏画布）+ docx（生成 Word）
 *   - pdfjs-dist 的 legacy 构建是 ESM（.mjs），低版本 Node 的 require 不支持，故用动态 import（模块缓存只加载一次）
 *   - standardFontDataUrl：标准字体（Helvetica 等未内嵌字体的 PDF）必需，指向包内 standard_fonts/ 目录
 *
 * 尺寸换算（自适应栏宽的等比 100%）：
 *   - 图片宽度 = docx 正文栏宽（页面宽 - 左右边距），高度按 PDF 页面原始宽高比等比缩放
 *   - docx 的 ImageRun.transformation 单位是 px（按 96DPI 换算成 EMU），PDF 页面单位是 pt（1pt = 1/72 英寸），px = pt * 4/3
 *   - 页面 A4 + 常规页边距（中文 Word 默认：上下 2.54cm / 左右 3.18cm，显式声明保证栏宽计算确定）
 */
const path = require('path');
const { createCanvas } = require('@napi-rs/canvas');
const { Document, Packer, Paragraph, ImageRun } = require('docx');

// A4 纵向，单位 twips（1/20 pt）：宽 11906 ≈ 210mm，高 16838 ≈ 297mm
const A4_PAGE = {
    width: 11906,
    height: 16838
};

// 常规页边距（中文 Word 默认）：上下 2.54cm=1440 twips，左右 3.18cm=1800 twips
const A4_MARGIN = {
    top: 1440,
    bottom: 1440,
    left: 1800,
    right: 1800
};

// 正文栏宽（pt）：twips / 20（11906 - 3600 = 8306 twips = 415.3pt）
const CONTENT_WIDTH_PT = (A4_PAGE.width - A4_MARGIN.left - A4_MARGIN.right) / 20;

// pdfjs-dist 延迟加载（动态 import 的 Promise 缓存，避免每个 PDF 重复加载）
let pdfjsPromise = null;
function loadPdfjs() {
    if (!pdfjsPromise) {
        //引入 PDF 解析渲染核心库
        pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
    }
    return pdfjsPromise;
}

// 标准字体目录：pdf.mjs 位于 <包>/legacy/build/，字体在 <包>/standard_fonts/
// 必须 / 结尾且用正斜杠（pdfjs 内部按 URL 校验尾斜杠）
function getStandardFontDataUrl() {
    return path.dirname(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).replace(/\\/g, '/') + '/../../standard_fonts/';
}

/**
 * PDF 逐页渲染为 PNG
 * @param {Buffer} pdfBuffer - PDF 文件二进制内容（引擎按 buffer 编码读入的 node.content）
 * @param {number} [scale=2] - 渲染倍率（2 ≈ 192DPI），仅影响清晰度，不影响返回的 width/height
 * @returns {Promise<Array<{data: Buffer, width: number, height: number}>>} 每页一项，width/height 为页面物理尺寸（pt）
 */
async function pdf2img(pdfBuffer, scale = 2) {
    const pdfjs = await loadPdfjs();

    // useWorkerFetch: Node 环境无 fetch 场景关闭；isEvalSupported: 关闭 eval 渲染路径
    // pdfjs.getDocument: 打开一份 PDF 文档，
    // 返回一个加载任务 PDFDocumentLoadingTask（代码里叫 task）,是 pdfjs 加载解析 PDF 的入口
    const task = pdfjs.getDocument({
        data: new Uint8Array(pdfBuffer),                 //把 Node 的 Buffer 转成 `Uint8Array`，直接把 PDF 的二进制内容喂给 pdfjs
        isEvalSupported: false,                          //控制是否允许 pdfjs 使用 `eval` 做优化
        useWorkerFetch: false,                           //控制 worker 线程读取 CMap、标准字体、WASM 资源时是否使用 `fetch`
        standardFontDataUrl: getStandardFontDataUrl(),   //标准字体目录地址，末尾必须带 `/`,字体文件存在才能正常渲染
    });

    //暂停当前 async 函数，直到这个 .promise 敲定，拿到结果赋值给 doc
    const doc = await task.promise;

    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);                              //根据页码拿到 PDF 页对象 page，拿到单页之后，才能做视口计算、渲染。
        const viewport = page.getViewport({                             //生成一个视口（viewport），决定 “渲染多大”，PDF 页面本身是矢量（pt），渲染到画布前要先确定画布大小
            scale                                                       //渲染倍率。`scale=2` 代表 2 倍放大渲染，图片更清晰
        });                                                             //还有可选 `rotation`、`offsetX`、`offsetY` 等

        const canvas = createCanvas(viewport.width, viewport.height);  //@napi-rs/canvas 的创建画布，不是 pdfjs 接口，给这一页准备一块离屏画布，作为渲染目标
        await page.render({                                            //把 PDF 矢量内容绘制到画布上下文。
            canvasContext: canvas.getContext('2d'),                    //画布 2D 上下文 `canvas.getContext('2d')`，pdfjs 画到这个上面
            viewport                                                   //刚才算出的视口，告诉它按哪个视口渲染。
        }).promise;

        pages.push({
            data: await canvas.encode('png'),                          // 把画布上画好的位图导出为 PNG 二进制 Buffer
            // 渲染尺寸 / scale = 1 倍视口 = 页面 pt 尺寸
            width: Math.round(viewport.width / scale),
            height: Math.round(viewport.height / scale),
        });

        await page.cleanup();                                          // 释放当前这一页在 pdfjs 内部占用的资源
    }

    await task.destroy();                                              // 释放任务占用的资源
    return pages;
}

async function* writingRules(inputArray, outputNodeTemplate, ctx) {
    // 1. 过滤发票 PDF（content 为 Buffer：引擎按 buffer 编码读取，见 ruleExt2EncMap 的 pdf 白名单）
    const pdfNodes = inputArray.filter(n => n.normExt === 'pdf');
    if (pdfNodes.length === 0) {
        ctx.logWarn('没有可处理的 .pdf 输入文件');
        return;
    }

    // 2. 逐份 PDF 转每页 PNG，自适应正文栏宽等比缩放插入段落（页面级图片自动换页）
    const paragraphs = [];
    for (const node of pdfNodes) {
        ctx.logInfo(`[pdf2docx] 转换: ${node.base}`);
        const pages = await pdf2img(node.content);
        pages.forEach((p, i) => {
            // 等比缩放：宽度铺满正文栏宽，高度按 PDF 页面原始宽高比换算
            const widthPt = CONTENT_WIDTH_PT;
            const heightPt = p.height * (widthPt / p.width);
            ctx.logDebug(`[pdf2docx] ${node.base} 第 ${i + 1}/${pages.length} 页 ${p.width} x ${p.height}pt -> ${widthPt.toFixed(1)} x ${heightPt.toFixed(1)}pt`);

            //把这个图片段落存进数组，后面整个数组作为文档的 `children` 一次性传给 `Document`
            paragraphs.push(new Paragraph({                     //`docx` 库的段落对象。Word 的内容都放在段落里；这里一个段落只放一张图片，方便 Word 自动分页。
                children: [new ImageRun({                       //`docx` 专门用来插入图片的对象
                    type: 'png',                                //声明图片格式是 PNG；
                    data: p.data,                               //图片二进制 Buffer，就是前面 `canvas.encode('png')` 输出的内容
                    // px = pt * 4/3（96DPI px 对 72DPI pt）
                    transformation: {                           // transformation 像素基准是 96 DPI
                        width: Math.round(widthPt * 4 / 3),
                        height: Math.round(heightPt * 4 / 3),
                    },
                })],
            }));

        });
    }

    // 3. 单次产出合并 docx（Packer 返回 Buffer，满足输出节点 content 契约）
    const word = new Document({         //创建一个 docx 文档实例，代表最终 `.docx` 文件
        sections: [{                    //文档节数组：Word 文档可以分成多个 “节”，每一节可以独立设置页面大小、边距、页眉页脚。这里只写了一节，所有发票图片都放在这一节里
            properties: {               //本节页面属性
                page: {
                    size: A4_PAGE,      //页面尺寸，`A4_PAGE` 是预先定义好的 A4 大小
                    margin: A4_MARGIN   //页边距，`A4_MARGIN` 固定上下左右边距，保证正文可用宽度稳定
                }
            },
            children: paragraphs,//图片段落数组
        }],
    });

    yield [{
        ...outputNodeTemplate,
        fileName: '发票合并',
        normExt: 'docx',
        //Packer是`docx` 库里面的打包器
        //toBuffer：把内存里的 Document 对象，序列化成 docx 二进制 Buffer
        content: await Packer.toBuffer(word),
    }];
}

module.exports = {
    name: 'pdf2img2docx',
    version: '1.0.0',
    process: writingRules,
    description: '发票 PDF 合并到 Word：逐页渲染 PNG，自适应正文栏宽等比 100% 缩放合并输出单个 docx',
    notes: '单文件实现；PDF 读取依赖引擎 buffer 编码白名单含 pdf',
    input: {
        normExt: 'pdf'
    },
    output: {
        normExt: 'docx',
        format: '所有输入发票 PDF 逐页转图合并后的单个 Word 文档'
    },
    rely: {
        'docx': '9.16.2',
        'pdfjs-dist': '6.5.438',
        '@napi-rs/canvas': '1.2.1'
    }
};
