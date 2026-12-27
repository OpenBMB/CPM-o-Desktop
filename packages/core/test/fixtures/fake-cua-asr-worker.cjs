// 用预设的识别事件驱动真实音频会话，无需麦克风或语音模型。
const { parentPort, workerData } = require('node:worker_threads');

for (const event of workerData) parentPort.postMessage(event);
