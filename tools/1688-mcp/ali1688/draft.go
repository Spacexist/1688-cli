package ali1688

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-rod/rod"
	alierr "starspace/ali1688-mcp/errors"
)

const (
	sellerOffers = "https://offer.1688.com/app/pages-group/manage-home/index.html"
	editDraft    = "https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId="
)

var draftNumber = regexp.MustCompile("^[1-9][0-9]{0,23}$")

//go:embed draft_list.js
var draftList string

//go:embed draft_read.js
var draftRead string

type DraftDifference struct {
	Field    string `json:"field"`
	Expected string `json:"expected"`
	Actual   string `json:"actual"`
}

type DraftCheck struct {
	originals   []draftOriginal
	TaskID      string            `json:"task_id"`
	ShopID      int64             `json:"shop_id"`
	Found       bool              `json:"found"`
	Complete    bool              `json:"complete"`
	DraftID     string            `json:"draft_id,omitempty"`
	Reopened    bool              `json:"reopened"`
	Differences []DraftDifference `json:"differences"`
	Missing     []string          `json:"missing"`
}

// Original CDN links never leave the shop process. Read only explicitly
// identified originals through the publish adapter's public Alibaba allowlist.
type draftOriginal struct {
	Field, Digest, Src string
}

func (c *DraftCheck) checkOriginals(ctx context.Context, images []draftOriginal, read func(context.Context, string) ([]byte, error)) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	hashes := make(map[string]string)
	total := 0
	for _, image := range images {
		actual, known := hashes[image.Src]
		if !known && ctx.Err() == nil && total < 48<<20 {
			data, err := read(ctx, image.Src)
			total += len(data)
			if err == nil && len(data) <= ImageLimit && total <= 48<<20 && strings.HasPrefix(http.DetectContentType(data), "image/") {
				sum := sha256.Sum256(data)
				actual = hex.EncodeToString(sum[:])
			}
			hashes[image.Src] = actual
		}
		if actual == "" {
			c.Missing = append(c.Missing, image.Field)
		} else if actual != image.Digest {
			c.Differences = append(c.Differences, DraftDifference{image.Field, image.Digest, actual})
		}
	}
}

func (r OfferRequest) ValidateDraftCheck() error {
	if r.Mode != "draft" || r.Confirm || r.ShopID <= 0 || strings.TrimSpace(r.ExpectedUsername) == "" ||
		(r.DraftID != "" && !draftNumber.MatchString(r.DraftID)) {
		return &FormError{"缺少目标店铺或账号，或草稿号、操作模式无效"}
	}
	return r.Validate()
}

func checkOfferAccount(p *rod.Page, username string) error {
	if username == "" { // Backward compatibility for old publish clients only.
		return nil
	}
	loggedIn, current := extract1688CookieIdentity(p)
	if !loggedIn || current != username {
		return alierr.ErrLoginRequired
	}
	return nil
}

func checkDraftSession(p *rod.Page, username string) error {
	if err := CheckPageBlocked(p); err != nil {
		return err
	}
	return checkOfferAccount(p, username)
}

func openDraftPage(p *rod.Page, target, username string) error {
	if err := p.Navigate(target); err != nil {
		return err
	}
	if err := p.WaitLoad(); err != nil {
		return err
	}
	return checkDraftSession(p, username)
}

func findDraft(p *rod.Page, in OfferRequest) (string, error) {
	target := sellerOffers
	for step := 0; step < 2; step++ {
		if err := openDraftPage(p, target, in.ExpectedUsername); err != nil {
			return "", err
		}
		value, err := p.Eval(withOfferFields(draftList), strings.TrimSpace(in.Cargo))
		if session := checkDraftSession(p, in.ExpectedUsername); session != nil {
			return "", session
		}
		var page struct {
			Complete bool
			DraftID  string
			ListPath string
		}
		if err != nil || value.Value.Unmarshal(&page) != nil {
			break
		}
		if page.Complete && (page.DraftID == "" || draftNumber.MatchString(page.DraftID)) {
			return page.DraftID, nil
		}
		// Accept only a known same-site list route, never navigate to arbitrary
		// links supplied by a product, draft row or browser response.
		switch page.ListPath {
		case "/app/pages-group/draft-list/index.html", "/app/pages-group/draft-manage/index.html",
			"/offer/manage/draftList.htm", "/offer/manage/offerDraftList.htm":
			target = "https://offer.1688.com" + page.ListPath
		default:
			return "", &FormError{"无法完整核对草稿箱，可能存在分页、货号缺失或重复，请在店铺后台核对"}
		}
	}
	return "", &FormError{"未能核对草稿箱，请先检查店铺页面"}
}

// CheckDraft never invokes the writer, submits a form or follows a draft's
// edit link. The only edit URL is reconstructed from a validated decimal ID.
func CheckDraft(ctx context.Context, p *rod.Page, in OfferRequest) (*DraftCheck, error) {
	if err := in.ValidateDraftCheck(); err != nil {
		return nil, err
	}
	p = p.Context(ctx)
	if err := checkOfferAccount(p, in.ExpectedUsername); err != nil {
		return nil, err
	}
	if in.DraftID == "" {
		id, err := findDraft(p, in)
		if err != nil {
			return nil, err
		}
		if id == "" {
			return &DraftCheck{TaskID: in.TaskID, ShopID: in.ShopID, Complete: true,
				Differences: []DraftDifference{}, Missing: []string{}}, nil
		}
		in.DraftID = id
	}
	if err := openDraftPage(p, editDraft+in.DraftID, in.ExpectedUsername); err != nil {
		return nil, err
	}
	username := in.ExpectedUsername
	in.ExpectedUsername = ""
	value, err := p.Eval(withOfferFields(draftRead), in)
	if session := checkDraftSession(p, username); session != nil {
		return nil, session
	}
	var check struct {
		DraftCheck
		Originals []draftOriginal
	}
	if err != nil || value.Value.Unmarshal(&check) != nil || check.DraftID != in.DraftID ||
		!check.Reopened || check.Differences == nil || check.Missing == nil || check.Originals == nil {
		return nil, &FormError{"未能重新打开对应草稿，或当前店铺编辑页无法核对"}
	}
	if len(check.Originals) > 0 {
		check.checkOriginals(ctx, check.Originals, readOfferImage)
		if err := checkDraftSession(p, username); err != nil {
			return nil, err
		}
	}
	check.originals = check.Originals
	check.TaskID, check.ShopID, check.Found = in.TaskID, in.ShopID, true
	return &check.DraftCheck, nil
}
