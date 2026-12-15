package configs

import (
	"crypto/rand"
	"math/big"

	"github.com/sirupsen/logrus"
	"starspace/ali1688-mcp/cookies"
)

const maxSeed = 1 << 31

// ResolveFingerprintSeed 决定浏览器指纹 seed：环境变量 > 会话文件 > 新生成并写回。
func ResolveFingerprintSeed(store cookies.Cookier) int {
	if seed := FingerprintSeedFromEnv(); seed > 0 {
		return seed
	}
	if seed := store.LoadSeed(); seed > 0 {
		return seed
	}
	seed := newSeed()
	if err := store.SaveSeed(seed); err != nil {
		logrus.Warnf("保存会话 seed 失败，本次使用临时值: %v", err)
	}
	return seed
}

func newSeed() int {
	n, err := rand.Int(rand.Reader, big.NewInt(maxSeed))
	if err != nil {
		return 1
	}
	return int(n.Int64()) + 1
}
