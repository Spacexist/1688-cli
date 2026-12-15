package configs

import (
	"os"
	"strconv"

	"github.com/sirupsen/logrus"
)

var (
	useHeadless     = true
	fingerprintSeed = 0
	proxy           = ""
	userDataDir     = ""
)

func InitHeadless(h bool) {
	useHeadless = h
}

func IsHeadless() bool {
	return useHeadless
}

func SetFingerprintSeed(s int) {
	fingerprintSeed = s
}

func FingerprintSeed() int {
	return fingerprintSeed
}

// FingerprintSeedFromEnv reads fixed seed from ALI1688_FP_SEED (fallback XHS_FP_SEED).
func FingerprintSeedFromEnv() int {
	s := os.Getenv("ALI1688_FP_SEED")
	if s == "" {
		s = os.Getenv("XHS_FP_SEED")
	}
	if s == "" {
		return 0
	}
	seed, err := strconv.Atoi(s)
	if err != nil || seed <= 0 {
		logrus.Warnf("invalid ALI1688_FP_SEED=%q, ignored (fallback to random seed)", s)
		return 0
	}
	return seed
}

func SetProxy(p string) {
	proxy = p
}

func Proxy() string {
	return proxy
}

func ProxyFromEnv() string {
	if p := os.Getenv("ALI1688_PROXY"); p != "" {
		return p
	}
	return ""
}

func SetUserDataDir(dir string) {
	userDataDir = dir
}

func UserDataDir() string {
	return userDataDir
}

func UserDataDirFromEnv() string {
	if dir := os.Getenv("ALI1688_USER_DATA_DIR"); dir != "" {
		return dir
	}
	return "profile_1688"
}
