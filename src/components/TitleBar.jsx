import { useState, useEffect } from 'react'
import { MinusOutlined, CloseOutlined, FullscreenOutlined, FullscreenExitOutlined } from '@ant-design/icons'

/**
 * 自定义无边框窗口标题栏组件。
 * - 整行设置 -webkit-app-region: drag，允许拖动窗口
 * - 右侧控制按钮区域设置 -webkit-app-region: no-drag，允许点击
 * - 通过 windowControl API 与主进程通信
 *
 * @param {{ version: string }} props
 */
export default function TitleBar({ version }) {
  const [isMaximized, setIsMaximized] = useState(false)

  useEffect(() => {
    const api = window.ytdlpApi?.windowControl
    if (!api) {
      return
    }

    // 初始化最大化状态
    api.isMaximized().then(setIsMaximized).catch(() => {})

    // 订阅后续变化
    const unsubscribe = api.onMaximizeChange(setIsMaximized)
    return unsubscribe
  }, [])

  const handleMinimize = () => window.ytdlpApi?.windowControl?.minimize()
  const handleMaximize = () => window.ytdlpApi?.windowControl?.maximize()
  const handleClose = () => window.ytdlpApi?.windowControl?.close()

  return (
    <div className="title-bar">
      <div className="title-bar-left">
        <span className="title-bar-title">可视化下载器</span>
        {version && (
          <span className="title-bar-version">{version}</span>
        )}
      </div>

      {/* 控制按钮区域：no-drag，允许鼠标点击 */}
      <div className="title-bar-controls">
        <button
          className="win-btn win-btn-min"
          onClick={handleMinimize}
          title="最小化"
          type="button"
        >
          <MinusOutlined />
        </button>
        <button
          className="win-btn win-btn-max"
          onClick={handleMaximize}
          title={isMaximized ? '还原' : '最大化'}
          type="button"
        >
          {isMaximized ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
        </button>
        <button
          className="win-btn win-btn-close"
          onClick={handleClose}
          title="关闭"
          type="button"
        >
          <CloseOutlined />
        </button>
      </div>
    </div>
  )
}
