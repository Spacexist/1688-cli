package ali1688

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestNormalizeCompanyURL(t *testing.T) {
	origin, listURL, err := NormalizeCompanyURL("shop123456.1688.com")
	require.NoError(t, err)
	require.Equal(t, "https://shop123456.1688.com", origin)
	require.Equal(t, "https://shop123456.1688.com/page/offerlist.htm?sortType=timeup", listURL)

	origin2, listURL2, err := NormalizeCompanyURL("https://hengguang.1688.com/page/offerlist.htm?spm=abc")
	require.NoError(t, err)
	require.Equal(t, "https://hengguang.1688.com", origin2)
	require.Contains(t, listURL2, "sortType=timeup")
	require.Contains(t, listURL2, "spm=abc")

	for _, bad := range []string{
		"",
		"http://127.0.0.1:3000/page/offerlist.htm",
		"https://evil1688.com/shop",
		"https://login.1688.com/member/signin.htm",
		"file:///etc/passwd",
	} {
		_, _, err := NormalizeCompanyURL(bad)
		require.Error(t, err, "expected rejection for %q", bad)
	}
}

func TestUnwrapJSONPAndParseMTOP(t *testing.T) {
	raw := ` mtopjsonp12({"api":"mtop.alibaba.alisite.cbu.server.moduleasyncservice","data":{"content":{"offerList":[{"offerId":88990011,"subject":"法式复古耳钉","price":"12.50","picUrl":"//img.alicdn.com/img/a.jpg","gmtCreate":"2026-12-10"}]}}}); `
	jsonBytes := unwrapJSONP(raw)
	require.NotEmpty(t, jsonBytes)

	var decoded any
	require.NoError(t, json.Unmarshal(jsonBytes, &decoded))

	var products []CompanyProduct
	seen := map[string]int{}
	parseOfferItemsFromAny(decoded, &products, seen)
	require.Len(t, products, 1)
	require.Equal(t, "88990011", products[0].OfferID)
	require.Equal(t, "法式复古耳钉", products[0].Title)
	require.Equal(t, "https://detail.1688.com/offer/88990011.html", products[0].URL)
	require.Equal(t, "https://img.alicdn.com/img/a.jpg", products[0].ImageURL)
	require.Equal(t, "12.50", products[0].Price)
	require.Equal(t, "2026-12-10", products[0].GmtCreate)

	liveShape := `{"api":"mtop.alibaba.alisite.cbu.server.moduleasyncservice","data":{"content":{"offerList":[{"id":"1028554184389","subject":"耳环几何","offerPrice":"8.50","gmtCreate":"1772629020000","thirtySaleQuantity":"12","quantityBegin":"1","offerImages":[{"imageURI":"img/ibank/abc.jpg","size310x310ImageURI":"img/ibank/abc.310x310.jpg"}]}]}}}`
	var liveDec any
	require.NoError(t, json.Unmarshal([]byte(liveShape), &liveDec))
	var liveProds []CompanyProduct
	parseOfferItemsFromAny(liveDec, &liveProds, map[string]int{})
	require.Len(t, liveProds, 1)
	require.Equal(t, "8.50", liveProds[0].Price)
	require.Equal(t, "https://cbu01.alicdn.com/img/ibank/abc.jpg", liveProds[0].ImageURL)
	require.Equal(t, "12", liveProds[0].SalesCount)
	require.Contains(t, liveProds[0].GmtCreate, "2026-03-04")
}

func TestEditDateIsNotPublicationDate(t *testing.T) {
	var products []CompanyProduct
	parseOfferItemsFromAny(map[string]any{
		"offerId": "88990012", "subject": "耳饰", "gmtModified": "2026-12-14",
	}, &products, map[string]int{})
	require.Len(t, products, 1)
	require.Empty(t, products[0].GmtCreate)
}

func TestMergeCompanyFromShopcard(t *testing.T) {
	var payload any
	require.NoError(t, json.Unmarshal([]byte(`{"data":{"companyName":"义乌市恒光饰品厂","rep_gmv_30d":"185000","byr_cnt_90d":420,"respRate3m":"96.4%"}}`), &payload))
	p := CompanyProfile{ShopURL: "https://hengguang.1688.com"}
	mergeCompanyFromShopcard(&p, payload)
	require.Equal(t, "义乌市恒光饰品厂", p.CompanyName)
	require.Equal(t, "185000", p.RepGmv30d)
	require.Equal(t, "420", p.BuyerCnt90d)
	require.Equal(t, "96.4%", p.ResponseRate)
}
