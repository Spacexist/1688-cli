package cookies

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestParseCookieInput(t *testing.T) {
	hdrCookies, err := ParseCookieInput("Cookie: cna=abc123; cookie2=xyz==; _nk_=testshop; __cn_logon_id__=testshop")
	require.NoError(t, err)
	require.Len(t, hdrCookies, 4)
	require.Equal(t, "cookie2", hdrCookies[1].Name)
	require.Equal(t, "xyz==", hdrCookies[1].Value)
	require.Equal(t, ".1688.com", hdrCookies[1].Domain)

	jsonCookies, err := ParseCookieInput(`[{"name":"cookie2","value":"v1","domain":".1688.com","httpOnly":true,"secure":true,"sameSite":"no_restriction"}]`)
	require.NoError(t, err)
	require.Len(t, jsonCookies, 1)
	require.True(t, jsonCookies[0].HTTPOnly)
	require.Equal(t, ".1688.com", jsonCookies[0].Domain)

	wrappedCookies, err := ParseCookieInput(`{"version":2,"cookies":[{"name":"lid","value":"shop1"}]}`)
	require.NoError(t, err)
	require.Len(t, wrappedCookies, 1)
	require.Equal(t, "lid", wrappedCookies[0].Name)

	_, err = ParseCookieInput("   ")
	require.Error(t, err)
}
