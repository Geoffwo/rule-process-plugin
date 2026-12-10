/**
 * img2docx 规则：图片合并到单个 Word
 *
 * 本插件符合 rule-process-plugin 框架约定：
 *   - 导出 module.exports = { name, version, process: writingRules, description, notes, input, output, rely }
 *   - writingRules(inputArray, outputNodeTemplate, ctx) 过滤输入图片，自适应正文栏宽等比缩放插入 docx，
 *     单次产出合并后的 Word 文件；可与 pdf2img 规则链式使用（PDF→PNG→docx）
 *
 * 尺寸换算（自适应栏宽的等比 100%）：
 *   - 图片宽度 = docx 正文栏宽（页面宽 - 左右边距），高度按图片原始宽高比等比缩放
 *   - docx 的 ImageRun.transformation 单位是 px（按 96DPI 换算成 EMU），px = pt * 4/3
 *   - 页面 A4 + 常规页边距（中文 Word 默认：上下 2.54cm / 左右 3.18cm，显式声明保证栏宽计算确定）
 *   - 图片尺寸探测用 sharp（项目既有依赖，txt2img 规则同款）
 */
const sharp = require('sharp');
const { Document, Packer, Paragraph, ImageRun } = require('docx');

// A4 纵向，单位 twips（1/20 pt）：宽 11906 ≈ 210mm，高 16838 ≈ 297mm
const A4_PAGE = { width: 11906, height: 16838 };
// 常规页边距（中文 Word 默认）：上下 2.54cm=1440 twips，左右 3.18cm=1800 twips
const A4_MARGIN = { top: 1440, bottom: 1440, left: 1800, right: 1800 };
// 正文栏宽（pt）：twips / 20（11906 - 3600 = 8306 twips = 415.3pt）
const CONTENT_WIDTH_PT = (A4_PAGE.width - A4_MARGIN.left - A4_MARGIN.right) / 20;

// 可处理的图片扩展名 → docx ImageRun 的 type
const IMG_TYPE_MAP = {
    'png': 'png',
    'jpg': 'jpg',
    'jpeg': 'jpg',
    'gif': 'gif',
    'bmp': 'bmp',
};

async function* writingRules(inputArray, outputNodeTemplate, ctx) {
    // 1. 过滤可处理的图片节点（content 为 Buffer：图片均在引擎 buffer 编码白名单）
    const imgNodes = inputArray.filter(n => IMG_TYPE_MAP[n.normExt]);
    if (imgNodes.length === 0) {
        ctx.logWarn('没有可处理的图片输入文件（支持 png/jpg/jpeg/gif/bmp）');
        return;
    }

    // 2. 逐张探测尺寸，自适应正文栏宽等比缩放插入段落（页面级图片自动换页）
    const paragraphs = [];
    for (const node of imgNodes) {
        const meta = await sharp(node.content).metadata();
        if (!meta.width || !meta.height) {
            ctx.logWarn(`[img2docx] 无法探测尺寸，跳过: ${node.base}`);
            continue;
        }

        // 等比缩放：宽度铺满正文栏宽，高度按图片原始宽高比换算
        const widthPt = CONTENT_WIDTH_PT;
        const heightPt = meta.height * (widthPt / meta.width);
        ctx.logDebug(`[img2docx] ${node.base} ${meta.width}x${meta.height}px -> ${widthPt.toFixed(1)}x${heightPt.toFixed(1)}pt`);

        //把这个图片段落存进数组，后面整个数组作为文档的 `children` 一次性传给 `Document`
        paragraphs.push(new Paragraph({                     //`docx` 库的段落对象。Word 的内容都放在段落里；这里一个段落只放一张图片，方便 Word 自动分页。
            children: [new ImageRun({                       //`docx` 专门用来插入图片的对象
                type: IMG_TYPE_MAP[node.normExt],                                //声明图片格式是 PNG；
                data: node.content,                               //图片二进制 Buffer，就是前面 `canvas.encode('png')` 输出的内容
                // px = pt * 4/3（96DPI px 对 72DPI pt）
                transformation: {                           // transformation 像素基准是 96 DPI
                    width: Math.round(widthPt * 4 / 3),
                    height: Math.round(heightPt * 4 / 3),
                },
            })],
        }));
    }

    if (paragraphs.length === 0) {
        ctx.logWarn('没有可插入的图片，跳过输出');
        return;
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
        fileName: '图片合并',
        normExt: 'docx',
        //Packer是`docx` 库里面的打包器
        //toBuffer：把内存里的 Document 对象，序列化成 docx 二进制 Buffer
        content: await Packer.toBuffer(word),
    }];
}

module.exports = {
    name: 'img2docx',
    version: '1.0.0',
    process: writingRules,
    description: '图片合并到 Word：自适应正文栏宽等比 100% 缩放，合并输出单个 docx（可接 pdf2img 的 PNG 输出）',
    notes: '单文件实现；图片尺寸探测依赖 sharp',
    input: {
        normExt: 'png、jpg、jpeg、gif、bmp'
    },
    output: {
        normExt: 'docx',
        format: '所有输入图片合并后的单个 Word 文档'
    },
    rely: {
        'docx': '9.16.2',
        'sharp': '0.34.5'
    }
};
