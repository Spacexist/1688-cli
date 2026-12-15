package main

import "starspace/ali1688-mcp/ali1688"

type ErrorResponse struct {
	Error   string `json:"error"`
	Code    string `json:"code"`
	Details any    `json:"details,omitempty"`
}

type SuccessResponse struct {
	Success bool   `json:"success"`
	Data    any    `json:"data"`
	Message string `json:"message,omitempty"`
}

type LoginStatusResponse struct {
	IsLoggedIn bool   `json:"is_logged_in"`
	Username   string `json:"username,omitempty"`
	UserID     string `json:"user_id,omitempty"`
}

type LoginQrcodeResponse struct {
	Timeout    string `json:"timeout"`
	IsLoggedIn bool   `json:"is_logged_in"`
	Img        string `json:"img,omitempty"`
}

type ImportCookiesAPIRequest struct {
	Cookies any   `json:"cookies" binding:"required"`
	Verify  *bool `json:"verify,omitempty"`
}

type ImportCookiesResponse struct {
	ImportedCount int    `json:"imported_count"`
	Verified      bool   `json:"verified"`
	IsLoggedIn    bool   `json:"is_logged_in"`
	Username      string `json:"username,omitempty"`
	Code          string `json:"code,omitempty"`
	Message       string `json:"message,omitempty"`
}

type CompanyScrapeAPIRequest struct {
	CompanyURL     string `json:"company_url" binding:"required"`
	MaxPages       int    `json:"max_pages,omitempty"`
	MaxProducts    int    `json:"max_products,omitempty"`
	IncludeDetails bool   `json:"include_details,omitempty"`
	DetailLimit    int    `json:"detail_limit,omitempty"`
}

type CompanyScrapeAPIResponse = ali1688.CompanyScrapeResult
