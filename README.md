# 双端流量计的交付区间与差额签收

只操作模拟水。interval 左闭右开，reset 绑定计数代次；hold 给出当时仍在管内的水量上下界，reclaim 为实际回收确认，startNext 是申请。 limit 约束本轮及遗留在管内的共同模拟容量。reclaim 的数值是已实际回收量，原保留区间应根据回收及其他实况重新核定。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
