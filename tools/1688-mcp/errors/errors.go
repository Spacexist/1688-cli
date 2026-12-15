package errors

import "errors"

var (
	// ErrLoginRequired 表示 1688 会话未登录或已跳转到登录页。
	ErrLoginRequired = errors.New("未登录或登录态已失效：请先在工作台扫码登录 1688 账号")

	// ErrVerificationRequired 表示命中 1688 滑块/风控验证页（punish/baxia），已暂停等待人工处理。
	ErrVerificationRequired = errors.New("触发 1688 安全核验（滑块/风控），已暂停自动化操作，请在打开的浏览器窗口完成验证后重试")

	// ErrInvalidTargetURL 表示输入的目标链接不是允许的 1688 店铺或公司主页。
	ErrInvalidTargetURL = errors.New("请输入合法的 1688 店铺或公司主页 URL（仅支持 https://*.1688.com）")

	// ErrCompanyDataEmpty 表示目标页面未能解析出公司信息或商品数据。
	ErrCompanyDataEmpty = errors.New("未从目标页面捕获到公司或商品数据，请确认页面可正常访问或检查登录状态")
)
