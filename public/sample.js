/*
 * 群聊阅读器 · 内置示例
 *
 * 一段 12 条的脱敏群聊，用来演示 QQ 群的视觉骨架：
 * 时间分割、连续消息合并、自己的消息靠右、引用回复、图片、语音、文件、撤回、系统提示。
 * 其中三条带手工写的示例解释（不是 AI 生成的，界面上带「示例」角标）。
 *
 * 后续接入真实导出后，这个文件只作为对照样本保留。
 */
(function (root) {
  'use strict';

  var SAMPLE_CONVERSATION_ID = 'sample-demo-001';

  var messages = [
    {
      id: 'sample-demo-001:0:0000a001',
      source: 'sample',
      sender: '阿杰',
      senderKnown: true,
      isSelf: true,
      role: '',
      kind: 'message',
      timestamp: '10:20',
      sourceOrder: 0,
      text: '列表页做好了吗？',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:1:0000a002',
      source: 'sample',
      sender: '小林',
      senderKnown: true,
      isSelf: false,
      role: 'admin',
      kind: 'message',
      timestamp: '10:21',
      sourceOrder: 1,
      text: '先用 mock 数据顶上，明天再联调。',
      elements: [],
      replyTo: { id: 'sample-demo-001:0:0000a001', sender: '阿杰', summary: '列表页做好了吗？' },
      isSample: true
    },
    {
      id: 'sample-demo-001:2:0000a003',
      source: 'sample',
      sender: '阿杰',
      senderKnown: true,
      isSelf: true,
      role: '',
      kind: 'message',
      timestamp: '10:22',
      sourceOrder: 2,
      text: '好，我先把页面做好。',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:3:0000a004',
      source: 'sample',
      sender: '阿杰',
      senderKnown: true,
      isSelf: true,
      role: '',
      kind: 'message',
      timestamp: '10:22',
      sourceOrder: 3,
      text: '',
      elements: [{ type: 'image', name: '7DCD79159090FB028B2407B9095555E4.png', src: null, width: 420, height: 236 }],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:4:0000a005',
      source: 'sample',
      sender: '小林',
      senderKnown: true,
      isSelf: false,
      role: 'admin',
      kind: 'message',
      timestamp: '10:24',
      sourceOrder: 4,
      text: '收到，那这版先按这个样子走。',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:5:0000a006',
      source: 'sample',
      sender: '小林',
      senderKnown: true,
      isSelf: false,
      role: 'admin',
      kind: 'message',
      timestamp: '10:24',
      sourceOrder: 5,
      text: '',
      elements: [{ type: 'voice', duration: 4, src: null }],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:6:0000a007',
      source: 'sample',
      sender: '老周',
      senderKnown: true,
      isSelf: false,
      role: '',
      kind: 'message',
      timestamp: '10:25',
      sourceOrder: 6,
      text: '接口文档我放群里了',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:7:0000a008',
      source: 'sample',
      sender: '老周',
      senderKnown: true,
      isSelf: false,
      role: '',
      kind: 'message',
      timestamp: '10:25',
      sourceOrder: 7,
      text: '',
      elements: [{ type: 'file', name: '接口文档-v3.pdf', size: 1258291, src: null }],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:8:0000a009',
      source: 'sample',
      sender: '小美',
      senderKnown: true,
      isSelf: false,
      role: 'owner',
      kind: 'message',
      timestamp: '10:28',
      sourceOrder: 8,
      text: '提测前记得把风险项列一下',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:9:0000a00a',
      source: 'sample',
      sender: '',
      senderKnown: false,
      isSelf: false,
      role: '',
      kind: 'recall',
      timestamp: '10:29',
      sourceOrder: 9,
      text: '小美 撤回了一条消息',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:10:0000a00b',
      source: 'sample',
      sender: '',
      senderKnown: false,
      isSelf: false,
      role: '',
      kind: 'system',
      timestamp: '10:30',
      sourceOrder: 10,
      text: '老周 邀请 阿凯 加入了群聊',
      elements: [],
      replyTo: null,
      isSample: true
    },
    {
      id: 'sample-demo-001:11:0000a00c',
      source: 'sample',
      sender: '老周',
      senderKnown: true,
      isSelf: false,
      role: '',
      kind: 'message',
      timestamp: '10:42',
      sourceOrder: 11,
      text: '@阿杰 提测时间定一下？',
      elements: [],
      replyTo: null,
      isSample: true
    }
  ];

  var explanations = {
    'sample-demo-001:0:0000a001': {
      text:
        '这是你自己问的一句话，在问列表页这件活有没有做完。' +
        '「列表页」指把聊天记录一条条列出来的那个页面，' +
        '「做好了吗」就是问能不能看了。群里当时还没人提过联调或交付，所以你问的是页面本身。',
      sample: true
    },
    'sample-demo-001:1:0000a002': {
      text:
        '小林的意思是先用假数据把页面填满。mock 数据是开发时临时编的样例数据，不接后台，' +
        '只为先把界面跑起来看效果。「明天再联调」指两边都做完之后再把前后端接起来。' +
        '这条里没说跟谁联调，上下文不足，可能指后台服务，也可能是另一个人。',
      sample: true
    },
    'sample-demo-001:2:0000a003': {
      text:
        '你认可了小林的方案，把「先做页面」这件活认到自己头上。' +
        '「先把页面做好」对应上一条的「先用 mock 数据顶上」，就是不真实等数据，先把界面搭出来。' +
        '联调时间你没接话，留给明天再说。',
      sample: true
    }
  };

  var conversation = {
    id: SAMPLE_CONVERSATION_ID,
    title: '产品研发群',
    source: 'sample',
    members: 5,
    messages: messages
  };

  var api = {
    SAMPLE_CONVERSATION_ID: SAMPLE_CONVERSATION_ID,
    conversation: conversation,
    explanations: explanations,
    getExplanation: function (messageId) {
      return explanations[messageId] || null;
    }
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ChatSample = api;
})(typeof self !== 'undefined' ? self : this);
