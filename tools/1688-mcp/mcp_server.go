package main

import (
	"context"
	"encoding/json"
	"fmt"
	"runtime/debug"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/sirupsen/logrus"
)

func boolPtr(b bool) *bool { return &b }

type ImportCookiesArgs struct {
	Cookies string `json:"cookies" jsonschema:"1688 Cookie 字符串或 JSON 数组"`
	Verify  bool   `json:"verify,omitempty" jsonschema:"导入后是否立即联机验证登录态"`
}

type ScrapeCompanyArgs struct {
	CompanyURL     string `json:"company_url" jsonschema:"1688 公司或店铺主页 URL（仅支持 https://*.1688.com）"`
	MaxPages       int    `json:"max_pages,omitempty" jsonschema:"最多抓取页数（1-5，默认 2）"`
	MaxProducts    int    `json:"max_products,omitempty" jsonschema:"最多返回商品数（1-100，默认 40）"`
	IncludeDetails bool   `json:"include_details,omitempty" jsonschema:"是否进入前 N 个新品详情页采集 SKU/重量等详情"`
	DetailLimit    int    `json:"detail_limit,omitempty" jsonschema:"详情补充最多商品数（1-10，默认 5）"`
}

func InitMCPServer(appServer *AppServer) *mcp.Server {
	server := mcp.NewServer(
		&mcp.Implementation{
			Name:    "1688-mcp",
			Version: "1.0.0",
		},
		nil,
	)
	registerTools(server, appServer)
	logrus.Info("1688 MCP Server initialized")
	return server
}

func withPanicRecovery[T any](
	toolName string,
	handler func(context.Context, *mcp.CallToolRequest, T) (*mcp.CallToolResult, any, error),
) func(context.Context, *mcp.CallToolRequest, T) (*mcp.CallToolResult, any, error) {
	return func(ctx context.Context, req *mcp.CallToolRequest, args T) (result *mcp.CallToolResult, resp any, err error) {
		defer func() {
			if r := recover(); r != nil {
				logrus.WithFields(logrus.Fields{"tool": toolName, "panic": r}).Error("MCP tool panicked")
				logrus.Errorf("Stack trace:\n%s", debug.Stack())
				result = &mcp.CallToolResult{
					Content: []mcp.Content{&mcp.TextContent{Text: fmt.Sprintf("工具 %s 内部异常: %v", toolName, r)}},
					IsError: true,
				}
				resp = nil
				err = nil
			}
		}()
		return handler(ctx, req, args)
	}
}

func jsonTextResult(v any) *mcp.CallToolResult {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return &mcp.CallToolResult{
			Content: []mcp.Content{&mcp.TextContent{Text: fmt.Sprintf("序列化失败: %v", err)}},
			IsError: true,
		}
	}
	return &mcp.CallToolResult{
		Content: []mcp.Content{&mcp.TextContent{Text: string(b)}},
	}
}

func errTextResult(err error) *mcp.CallToolResult {
	return &mcp.CallToolResult{
		Content: []mcp.Content{&mcp.TextContent{Text: err.Error()}},
		IsError: true,
	}
}

func registerTools(server *mcp.Server, appServer *AppServer) {
	mcp.AddTool(server, &mcp.Tool{
		Name:        "check_login_status_1688",
		Description: "检查当前 1688 店铺会话是否已登录及账号昵称",
		Annotations: &mcp.ToolAnnotations{Title: "Check 1688 Login", ReadOnlyHint: true},
	}, withPanicRecovery("check_login_status_1688", func(ctx context.Context, _ *mcp.CallToolRequest, _ any) (*mcp.CallToolResult, any, error) {
		res, err := appServer.aliService.CheckLoginStatus(ctx)
		if err != nil {
			return errTextResult(err), nil, nil
		}
		return jsonTextResult(res), nil, nil
	}))

	mcp.AddTool(server, &mcp.Tool{
		Name:        "get_login_qrcode_1688",
		Description: "获取 1688 登录扫码二维码，并在后台等待扫码完成后自动持久化 Cookies",
		Annotations: &mcp.ToolAnnotations{Title: "Get 1688 Login QR Code", ReadOnlyHint: true},
	}, withPanicRecovery("get_login_qrcode_1688", func(ctx context.Context, _ *mcp.CallToolRequest, _ any) (*mcp.CallToolResult, any, error) {
		res, err := appServer.aliService.GetLoginQrcode(ctx)
		if err != nil {
			return errTextResult(err), nil, nil
		}
		return jsonTextResult(res), nil, nil
	}))

	mcp.AddTool(server, &mcp.Tool{
		Name:        "delete_cookies_1688",
		Description: "清理当前 1688 会话的 Cookies 文件并重置登录状态",
		Annotations: &mcp.ToolAnnotations{Title: "Delete 1688 Cookies", DestructiveHint: boolPtr(true)},
	}, withPanicRecovery("delete_cookies_1688", func(ctx context.Context, _ *mcp.CallToolRequest, _ any) (*mcp.CallToolResult, any, error) {
		if err := appServer.aliService.DeleteCookies(ctx); err != nil {
			return errTextResult(err), nil, nil
		}
		return jsonTextResult(map[string]bool{"deleted": true}), nil, nil
	}))

	mcp.AddTool(server, &mcp.Tool{
		Name:        "import_cookies_1688",
		Description: "直接导入 1688 Cookie（支持 Cookie 请求头或 JSON 数组）并持久化登录态",
		Annotations: &mcp.ToolAnnotations{Title: "Import 1688 Cookies"},
	}, withPanicRecovery("import_cookies_1688", func(ctx context.Context, _ *mcp.CallToolRequest, args ImportCookiesArgs) (*mcp.CallToolResult, any, error) {
		res, err := appServer.aliService.ImportCookies(ctx, args.Cookies, args.Verify)
		if err != nil {
			return errTextResult(err), nil, nil
		}
		return jsonTextResult(res), nil, nil
	}))

	mcp.AddTool(server, &mcp.Tool{
		Name:        "scrape_company_1688",
		Description: "进入指定 1688 公司/店铺 URL，获取最新公司概况指标及商品（ID、标题、URL、图片、价格、上新时间）",
		Annotations: &mcp.ToolAnnotations{Title: "Scrape 1688 Company", ReadOnlyHint: true},
	}, withPanicRecovery("scrape_company_1688", func(ctx context.Context, _ *mcp.CallToolRequest, args ScrapeCompanyArgs) (*mcp.CallToolResult, any, error) {
		res, err := appServer.aliService.ScrapeCompany(ctx, &CompanyScrapeAPIRequest{
			CompanyURL:     args.CompanyURL,
			MaxPages:       args.MaxPages,
			MaxProducts:    args.MaxProducts,
			IncludeDetails: args.IncludeDetails,
			DetailLimit:    args.DetailLimit,
		})
		if err != nil {
			return errTextResult(err), nil, nil
		}
		return jsonTextResult(res), nil, nil
	}))
}
