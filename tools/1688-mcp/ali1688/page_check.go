package ali1688

import (
	"fmt"
	"strings"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
	"github.com/sirupsen/logrus"
	alierr "starspace/ali1688-mcp/errors"
)

func classifyBlockedURL(rawURL string) error {
	lower := strings.ToLower(strings.TrimSpace(rawURL))
	if lower == "" {
		return nil
	}

	if strings.Contains(lower, "_____tmd_____") ||
		strings.Contains(lower, "/punish") ||
		strings.Contains(lower, "baxia") ||
		strings.Contains(lower, "verify.1688.com") ||
		strings.Contains(lower, "sec.1688.com") {
		return fmt.Errorf("%w (url=%s)", alierr.ErrVerificationRequired, rawURL)
	}

	if strings.Contains(lower, "login.1688.com") ||
		strings.Contains(lower, "pass.1688.com") ||
		strings.Contains(lower, "login.taobao.com") ||
		strings.Contains(lower, "passport.alibabagroup.com") {
		return fmt.Errorf("%w (url=%s)", alierr.ErrLoginRequired, rawURL)
	}

	return nil
}

func scanFrameTree(node *proto.PageFrameTree) error {
	if node == nil || node.Frame == nil {
		return nil
	}
	if err := classifyBlockedURL(node.Frame.URL); err != nil {
		return err
	}
	for _, child := range node.ChildFrames {
		if err := scanFrameTree(child); err != nil {
			return err
		}
	}
	return nil
}

// CheckPageBlocked inspects the frame tree and visible punish/slider markers.
// It never attempts to solve or bypass verification challenges; callers must pause for human action.
func CheckPageBlocked(page *rod.Page) error {
	if page == nil {
		return nil
	}
	res, err := (proto.PageGetFrameTree{}).Call(page)
	if err != nil {
		logrus.Debugf("CheckPageBlocked PageGetFrameTree skipped: %v", err)
	} else if err := scanFrameTree(res.FrameTree); err != nil {
		return err
	}

	domCheck, evalErr := page.Eval(`() => {
		const punish = document.querySelector("#nc_1_n1z, .nc-container, #baxia-dialog-content, .baxia-dialog, iframe[src*='punish']");
		if (punish) {
			const rect = punish.getBoundingClientRect();
			if (rect.width > 0 || rect.height > 0) return "verification";
		}
		return "";
	}`)
	if evalErr == nil && domCheck.Value.String() == "verification" {
		return alierr.ErrVerificationRequired
	}
	return nil
}
